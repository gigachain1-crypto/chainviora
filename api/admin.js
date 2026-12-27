// api/admin.js
// GIGACHAIN Unified High-Security Serverless Administration Gateway
// - Reads/writes locked public.admin_settings table (isolated from public.transactions)
// - Cryptographic JWT signing derived from DB secret + ADMIN_JWT_SECRET + SUPABASE_SERVICE_ROLE_KEY
// - Token versioning (revokes all previous admin JWTs on password or 2FA change)
// - Scrypt password hashing, 2FA RFC 6238 TOTP, brute-force IP lockout, Audit Logging

const crypto = require('crypto');
const https = require('https');
const {
  isRateLimited,
  getClientIp,
  getServiceSupabaseClient,
  getAdminJwtSecret,
  hashPassword,
  verifyPassword,
  sanitizeObject,
  isValidEmail,
  isDisposableOrTestEmail
} = require('./_security');

function sendResendEmail(payload) {
  const RESEND_API_KEY = process.env.RESEND_API_KEY;
  if (!RESEND_API_KEY) return Promise.resolve({ status: 500, error: 'No RESEND_API_KEY' });
  return new Promise((resolve) => {
    const dataString = JSON.stringify(payload);
    const req = https.request(
      'https://api.resend.com/emails',
      {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${RESEND_API_KEY}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(dataString)
        }
      },
      (res) => {
        let body = '';
        res.on('data', chunk => body += chunk);
        res.on('end', () => {
          let json = {};
          try { json = JSON.parse(body); } catch (e) { json = { raw: body }; }
          resolve({ status: res.statusCode, data: json });
        });
      }
    );
    req.on('error', err => resolve({ status: 500, error: err.message }));
    req.write(dataString);
    req.end();
  });
}

async function sendAdminEmail(to, subject, html) {
  let sendRes = await sendResendEmail({
    from: 'Chainviora Support <support@chainviora.com>',
    to,
    subject,
    html
  });
  if (sendRes.status === 403 && sendRes.data?.message?.includes('not verified')) {
    sendRes = await sendResendEmail({
      from: 'Chainviora Security <onboarding@resend.dev>',
      to,
      subject,
      html
    });
  }
  return sendRes;
}

const DEFAULT_ADMIN_RECOVERY_EMAIL = 'support@chainviora.com';

function getAuthorizedRecoveryEmail(config) {
  const envEmail = (process.env.ADMIN_RECOVERY_EMAIL || '').trim().toLowerCase();
  const cfgEmail = (config && config.admin_recovery_email ? String(config.admin_recovery_email) : '').trim().toLowerCase();
  const email = envEmail || cfgEmail || DEFAULT_ADMIN_RECOVERY_EMAIL;
  if (!email || !isValidEmail(email) || isDisposableOrTestEmail(email)) return '';
  return email;
}

function maskEmail(email) {
  if (!email || !email.includes('@')) return 'authorized email';
  const [local, domain] = email.split('@');
  const head = local.slice(0, Math.min(2, local.length));
  return `${head}***@${domain}`;
}

function escapeEmailHtml(val) {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function computeAdminResetSig(config, recoveryEmail, nonce, otp, expiresAt) {
  const secret = getAdminJwtSecret(config);
  const userNorm = String((config && config.admin_username) || '').trim().toLowerCase();
  const ver = (config && config.token_version) || 1;
  return crypto
    .createHmac('sha256', secret)
    .update(`admin-reset-v1:${userNorm}:${recoveryEmail}:${ver}:${nonce}:${otp}:${expiresAt}`)
    .digest('hex');
}

// Track failed admin logins per IP in memory (locks out 15 min after 5 bad tries)
const failedLoginTracker = new Map();
function isLoginLocked(ip) {
  const rec = failedLoginTracker.get(ip);
  if (!rec) return false;
  if (rec.lockedUntil && Date.now() < rec.lockedUntil) return true;
  if (rec.lockedUntil && Date.now() >= rec.lockedUntil) {
    failedLoginTracker.delete(ip);
  }
  return false;
}
function recordFailedLogin(ip) {
  const rec = failedLoginTracker.get(ip) || { count: 0, lockedUntil: 0 };
  rec.count++;
  if (rec.count >= 5) {
    rec.lockedUntil = Date.now() + 15 * 60 * 1000;
  }
  failedLoginTracker.set(ip, rec);
}
function clearFailedLogin(ip) {
  failedLoginTracker.delete(ip);
}

// ─── Pure Node.js RFC 6238 TOTP (Google Authenticator) ──────────────────────
function base32toHex(base32) {
  const base32chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  let hex = '';
  for (let i = 0; i < base32.length; i++) {
    const val = base32chars.indexOf(base32.charAt(i).toUpperCase());
    if (val === -1) continue;
    bits += val.toString(2).padStart(5, '0');
  }
  for (let i = 0; i + 4 <= bits.length; i += 4) {
    const chunk = bits.substr(i, 4);
    hex += parseInt(chunk, 2).toString(16);
  }
  return hex;
}

function generateTOTP(secret, stepOffset = 0) {
  const hexSecret = base32toHex(secret);
  const secretBuf = Buffer.from(hexSecret, 'hex');
  const epoch = Math.floor(Date.now() / 1000.0);
  const time = Buffer.alloc(8);
  const counter = Math.floor(epoch / 30) + stepOffset;
  time.writeBigInt64BE(BigInt(counter));
  const hmac = crypto.createHmac('sha1', secretBuf);
  hmac.update(time);
  const digest = hmac.digest();
  const offset = digest[digest.length - 1] & 0xf;
  const code = (
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff)
  ) % 1000000;
  return code.toString().padStart(6, '0');
}

function verifyTOTP(token, secret) {
  if (!token || !secret) return false;
  token = String(token).trim();
  for (const offset of [-1, 0, 1]) {
    if (generateTOTP(secret, offset) === token) return true;
  }
  return false;
}

function generateBase32Secret(length = 16) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bytes = crypto.randomBytes(length);
  let secret = '';
  for (let i = 0; i < length; i++) {
    secret += chars[bytes[i] % chars.length];
  }
  return secret;
}

// ─── Timing-Safe HMAC-SHA256 Token Helpers ───────────────────────────────────
function signToken(payload, config) {
  const jwtSecret = getAdminJwtSecret(config);
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', jwtSecret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

function verifyToken(token, config) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  const jwtSecret = getAdminJwtSecret(config);
  const expectedSig = crypto.createHmac('sha256', jwtSecret).update(`${header}.${body}`).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;

  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (payload.exp && payload.exp < Math.floor(Date.now() / 1000)) return null;
    const expectedVer = (config && config.token_version) || 1;
    if ((payload.ver || 1) !== expectedVer) return null;
    return payload;
  } catch (e) {
    return null;
  }
}

// ─── Isolated Admin Config Storage Helper ────────────────────────────────────
async function getAdminConfig(supabase) {
  // Primary: dedicated locked admin_settings table
  try {
    const { data, error } = await supabase
      .from('admin_settings')
      .select('value')
      .eq('key', 'main')
      .maybeSingle();

    if (!error && data && data.value) {
      const cfg = typeof data.value === 'string' ? JSON.parse(data.value) : data.value;
      if (!cfg.jwt_secret) cfg.jwt_secret = crypto.randomBytes(32).toString('hex');
      if (!cfg.token_version) cfg.token_version = 1;
      return cfg;
    }
  } catch (e) { }

  // Transition fallback: read legacy row ONLY if admin_settings table isn't created yet
  try {
    const { data } = await supabase
      .from('transactions')
      .select('notes')
      .eq('tx_hash', 'system_admin_config')
      .maybeSingle();

    if (data && data.notes) {
      const cfg = JSON.parse(data.notes);
      if (!cfg.jwt_secret) cfg.jwt_secret = crypto.randomBytes(32).toString('hex');
      if (!cfg.token_version) cfg.token_version = 1;
      return cfg;
    }
  } catch (e) {
    console.error('getAdminConfig error:', e.message);
  }

  // Fail closed — never return hardcoded admin passwords
  return null;
}

async function saveAdminConfig(supabase, config) {
  config.updated_at = new Date().toISOString();
  if (!config.jwt_secret) config.jwt_secret = crypto.randomBytes(32).toString('hex');
  if (!config.token_version) config.token_version = 1;

  // Attempt isolated admin_settings upsert first
  const { error: settingsErr } = await supabase
    .from('admin_settings')
    .upsert({
      key: 'main',
      value: config,
      updated_at: config.updated_at
    }, { onConflict: 'key' });

  if (!settingsErr) {
    // Clean up legacy config row from transactions if migration complete
    try {
      await supabase.from('transactions').delete().eq('tx_hash', 'system_admin_config');
    } catch (e) { }
    return;
  }

  // If admin_settings table has not yet been created via SQL migration, update legacy row cleanly
  const notesStr = JSON.stringify(config);
  const { data: existing } = await supabase
    .from('transactions')
    .select('id')
    .eq('tx_hash', 'system_admin_config')
    .maybeSingle();

  if (existing) {
    await supabase
      .from('transactions')
      .update({ notes: notesStr, status: 'active' })
      .eq('tx_hash', 'system_admin_config');
  }
}

async function writeAuditLog(supabase, actor, action, ip, targetId, details) {
  console.log(`[ADMIN_AUDIT] ${new Date().toISOString()} actor=${actor} action=${action} target=${targetId || '-'} ip=${ip}`);
  try {
    await supabase.from('admin_audit_logs').insert({
      actor: String(actor || 'admin'),
      action: String(action),
      ip_address: String(ip || '0.0.0.0'),
      target_id: targetId ? String(targetId) : null,
      details: details || {},
      created_at: new Date().toISOString()
    });
  } catch (e) { }
}

module.exports = async (req, res) => {
  const origin = req.headers['origin'] || req.headers['referer'] || '';
  const allowedAdminOrigins = [
    'https://www.chainviora.com',
    'https://chainviora.com',
    'http://localhost:3000',
    'http://localhost:5500',
    'http://127.0.0.1:5500',
    'http://127.0.0.1:3000'
  ];
  const isAllowedOrigin = allowedAdminOrigins.some(o => origin.startsWith(o)) || /^https:\/\/chainviora-[a-z0-9-]+\.vercel\.app/.test(origin);

  if (origin && isAllowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Cache-Control', 'no-store, no-cache, max-age=0, must-revalidate');

  if (req.method === 'OPTIONS') return res.status(200).end();

  const ua = req.headers['user-agent'] || '';
  const BOT_PATTERNS = [/sqlmap/i, /nikto/i, /nessus/i, /masscan/i, /dirbuster/i, /havij/i, /acunetix/i, /zgrab/i, /nmap/i];
  if (BOT_PATTERNS.some(p => p.test(ua))) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const clientIp = getClientIp(req);
  const action = req.query.action || (req.body && req.body.action);

  const rateCfg = (action === 'request_reset_otp')
    ? { max: 3, windowMs: 60 * 1000 }
    : (action === 'login' || action === 'change_password' || action === 'reset_password_with_otp' || action === 'update_recovery_email')
      ? { max: 5, windowMs: 60 * 1000 }
      : action === 'process_withdrawal'
        ? { max: 10, windowMs: 60 * 1000 }
        : { max: 30, windowMs: 60 * 1000 };

  if (isRateLimited(clientIp, `admin::${action || 'general'}`, rateCfg.max, rateCfg.windowMs)) {
    res.setHeader('Retry-After', '60');
    return res.status(429).json({ error: 'Too many requests. Please wait before trying again.' });
  }

  let supabase;
  let config;
  try {
    supabase = getServiceSupabaseClient();
    config = await getAdminConfig(supabase);
  } catch (initErr) {
    console.error('Admin init error:', initErr.message);
    return res.status(503).json({ error: 'Admin service unavailable. Check server configuration.' });
  }

  // 1. PUBLIC ENDPOINT: Active announcements for dashboard bell (no internal metadata)
  if (action === 'get_public_notifications') {
    const safeList = ((config && config.notifications) || []).map(n => ({
      id: n.id,
      title: n.title,
      type: n.type || 'Network Announcement',
      message: n.message,
      priority: n.priority || 'normal',
      created_at: n.created_at
    }));
    return res.status(200).json({ success: true, notifications: safeList });
  }

  if (!config) {
    return res.status(503).json({
      success: false,
      message: 'Admin configuration not initialized in database. Run SQL setup script first.'
    });
  }

  // 2. ADMIN & STAFF LOGIN
  if (action === 'login') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    if (isLoginLocked(clientIp)) {
      return res.status(429).json({
        success: false,
        message: 'Too many failed attempts. Login temporarily locked for 15 minutes.'
      });
    }

    const rawBody = req.body || {};
    let cleanUsername = '';
    let cleanTwoFactor = '';
    try {
      const safeMeta = sanitizeObject({ username: rawBody.username, twoFactorCode: rawBody.twoFactorCode });
      cleanUsername = safeMeta.username ? String(safeMeta.username).trim() : '';
      cleanTwoFactor = safeMeta.twoFactorCode ? String(safeMeta.twoFactorCode).trim() : '';
    } catch (sErr) {
      return res.status(400).json({ success: false, message: 'Invalid characters in login request.' });
    }

    const password = rawBody.password;
    const twoFactorCode = cleanTwoFactor;
    if (!cleanUsername || !password) {
      return res.status(400).json({ success: false, message: 'Username and password required' });
    }

    const cleanPassword = String(password).trim();

    if (!config.admin_username) {
      return res.status(503).json({ success: false, message: 'Admin credentials not initialized.' });
    }

    if (cleanUsername.toLowerCase() === config.admin_username.toLowerCase()) {
      const storedPass = config.admin_password_hash || config.admin_password;
      if (!verifyPassword(cleanPassword, storedPass)) {
        recordFailedLogin(clientIp);
        await writeAuditLog(supabase, cleanUsername, 'login_failed', clientIp, null, { reason: 'bad_password' });
        return res.status(401).json({ success: false, message: 'Invalid admin credentials' });
      }

      if (config.two_factor_enabled && config.two_factor_secret) {
        if (!twoFactorCode) {
          return res.status(200).json({
            success: false,
            require2FA: true,
            message: 'Please enter your 6-digit Google Authenticator code.'
          });
        }
        if (!verifyTOTP(twoFactorCode, config.two_factor_secret)) {
          recordFailedLogin(clientIp);
          await writeAuditLog(supabase, cleanUsername, 'login_failed_2fa', clientIp, null, {});
          return res.status(401).json({ success: false, message: 'Invalid Google Authenticator code' });
        }
      }

      clearFailedLogin(clientIp);

      // Auto-upgrade legacy plaintext password to salted scrypt hash in DB
      if (!config.admin_password_hash && config.admin_password) {
        config.admin_password_hash = hashPassword(cleanPassword);
        delete config.admin_password;
        await saveAdminConfig(supabase, config);
      }

      const token = signToken({
        sub: config.admin_username,
        role: 'superadmin',
        permissions: ['*'],
        name: 'Super Administrator',
        ver: config.token_version || 1,
        exp: Math.floor(Date.now() / 1000) + (8 * 3600)
      }, config);

      await writeAuditLog(supabase, config.admin_username, 'login_success', clientIp, null, { role: 'superadmin' });

      return res.status(200).json({
        success: true,
        token,
        role: 'superadmin',
        permissions: ['*'],
        name: 'Super Administrator',
        twoFactorEnabled: !!config.two_factor_enabled,
        recoveryEmailConfigured: !!getAuthorizedRecoveryEmail(config),
        recoveryEmailMasked: getAuthorizedRecoveryEmail(config) ? maskEmail(getAuthorizedRecoveryEmail(config)) : '',
        recoveryEmailLockedByEnv: !!(process.env.ADMIN_RECOVERY_EMAIL || '').trim()
      });
    }

    const staffList = config.staff || [];
    const staff = staffList.find(s => s.username.toLowerCase() === cleanUsername.toLowerCase());
    if (staff && verifyPassword(cleanPassword, staff.password_hash || staff.password)) {
      clearFailedLogin(clientIp);

      if (!staff.password_hash && staff.password) {
        staff.password_hash = hashPassword(cleanPassword);
        delete staff.password;
        await saveAdminConfig(supabase, config);
      }

      const token = signToken({
        sub: staff.username,
        role: 'staff',
        permissions: staff.permissions || ['deposits', 'withdrawals'],
        name: staff.name,
        ver: config.token_version || 1,
        exp: Math.floor(Date.now() / 1000) + (8 * 3600)
      }, config);

      await writeAuditLog(supabase, staff.username, 'login_success', clientIp, null, { role: 'staff' });

      return res.status(200).json({
        success: true,
        token,
        role: 'staff',
        permissions: staff.permissions || [],
        name: staff.name,
        twoFactorEnabled: false
      });
    }

    recordFailedLogin(clientIp);
    await writeAuditLog(supabase, cleanUsername, 'login_failed', clientIp, null, { reason: 'unknown_user' });
    return res.status(401).json({ success: false, message: 'Invalid credentials' });
  }

  // 2B. ADMIN FORGOT PASSWORD: REQUEST 6-DIGIT OTP (STRICTLY TO SERVER-CONFIGURED OWNER EMAIL)
  if (action === 'request_reset_otp') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    if (isLoginLocked(clientIp)) {
      return res.status(429).json({
        success: false,
        message: 'Too many failed attempts. Password reset temporarily locked for 15 minutes.'
      });
    }

    let cleanUsername = '';
    try {
      const safeMeta = sanitizeObject({ username: (req.body || {}).username });
      cleanUsername = safeMeta.username ? String(safeMeta.username).trim() : '';
    } catch (sErr) {
      return res.status(400).json({ success: false, message: 'Invalid characters in username.' });
    }

    if (!cleanUsername) {
      return res.status(400).json({ success: false, message: 'Please enter your admin username.' });
    }

    if (!config.admin_username || cleanUsername.toLowerCase() !== config.admin_username.toLowerCase()) {
      recordFailedLogin(clientIp);
      await writeAuditLog(supabase, cleanUsername, 'reset_otp_unknown_user', clientIp, null, {});
      return res.status(400).json({ success: false, message: 'Invalid admin username.' });
    }

    const recoveryEmail = getAuthorizedRecoveryEmail(config);
    if (!recoveryEmail) {
      await writeAuditLog(supabase, config.admin_username, 'reset_otp_unconfigured', clientIp, null, {});
      return res.status(503).json({
        success: false,
        message: 'Admin recovery email is not configured on the server. Set ADMIN_RECOVERY_EMAIL in Vercel Environment Variables.'
      });
    }

    const lastSentMs = config.last_reset_otp_sent_at ? Date.parse(config.last_reset_otp_sent_at) : 0;
    if (lastSentMs && (Date.now() - lastSentMs) < 60 * 1000) {
      const waitSec = Math.ceil((60 * 1000 - (Date.now() - lastSentMs)) / 1000);
      return res.status(429).json({
        success: false,
        message: `Please wait ${waitSec}s before requesting another reset code.`
      });
    }

    const otp = crypto.randomInt(100000, 1000000).toString();
    const resetNonce = crypto.randomBytes(16).toString('hex');
    const expiresAt = Date.now() + 10 * 60 * 1000;
    const sig = computeAdminResetSig(config, recoveryEmail, resetNonce, otp, expiresAt);
    const resetToken = `${sig}.${expiresAt}`;

    const emailSubject = 'GIGACHAIN Admin Password Reset Code';
    const emailHtml = `
      <!DOCTYPE html>
      <html>
      <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
      <body style="margin:0;padding:0;background-color:#0b0f19;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#f8fafc;">
        <div style="max-width:520px;margin:28px auto;background:#0f172a;border:1px solid #334155;border-radius:16px;overflow:hidden;">
          <div style="background:linear-gradient(135deg,#0f172a 0%,#1e1b4b 100%);padding:26px 24px;text-align:center;border-bottom:1px solid #334155;">
            <div style="font-size:11px;font-weight:800;color:#fbbf24;letter-spacing:1.5px;text-transform:uppercase;margin-bottom:6px;">GIGACHAIN Admin Security</div>
            <h1 style="margin:0;font-size:20px;font-weight:800;color:#ffffff;">Admin Password Reset Code</h1>
          </div>
          <div style="padding:26px 24px;">
            <p style="font-size:14px;color:#cbd5e1;line-height:1.6;margin-top:0;">A password reset was requested for Superadmin account <strong>${escapeEmailHtml(config.admin_username)}</strong>.</p>
            <div style="background:#020617;border:1px solid #f59e0b;border-radius:12px;padding:18px;text-align:center;margin:20px 0;">
              <div style="font-size:11px;color:#94a3b8;text-transform:uppercase;letter-spacing:1px;margin-bottom:8px;">Your 6-Digit Reset OTP</div>
              <div style="font-size:32px;font-weight:900;letter-spacing:8px;color:#fbbf24;font-family:monospace;">${otp}</div>
              <div style="font-size:11px;color:#94a3b8;margin-top:8px;">Valid for 10 minutes &bull; Single-use only</div>
            </div>
            <p style="font-size:12px;color:#94a3b8;line-height:1.5;margin-bottom:0;">Request IP: <code style="color:#e2e8f0;">${escapeEmailHtml(clientIp)}</code><br>If you did not request this reset, ignore this email and verify your admin security settings immediately.</p>
          </div>
        </div>
      </body>
      </html>`;

    const sendRes = await sendAdminEmail(recoveryEmail, emailSubject, emailHtml);
    if (!(sendRes.status >= 200 && sendRes.status < 300)) {
      console.error('Admin reset OTP email failed:', sendRes.status, sendRes.data || sendRes.error);
      await writeAuditLog(supabase, config.admin_username, 'reset_otp_email_failed', clientIp, null, { status: sendRes.status });
      const errMsg = sendRes.data?.message || '';
      if (errMsg.includes('testing emails') || errMsg.includes('testing email address')) {
        return res.status(400).json({
          success: false,
          message: "Resend Notice: Verify 'chainviora.com' domain in Resend to deliver admin reset OTP."
        });
      }
      return res.status(502).json({
        success: false,
        message: 'Failed to send reset OTP email. Check Resend API configuration.'
      });
    }

    config.active_reset = {
      nonce: resetNonce,
      expires_at: expiresAt,
      attempts: 0
    };
    config.last_reset_otp_sent_at = new Date().toISOString();
    await saveAdminConfig(supabase, config);
    await writeAuditLog(supabase, config.admin_username, 'reset_otp_sent', clientIp, null, { to: maskEmail(recoveryEmail) });

    return res.status(200).json({
      success: true,
      resetToken,
      maskedEmail: maskEmail(recoveryEmail),
      require2FA: !!(config.two_factor_enabled && config.two_factor_secret),
      message: `6-digit reset OTP sent to ${maskEmail(recoveryEmail)}. Valid for 10 minutes.`
    });
  }

  // 2C. ADMIN FORGOT PASSWORD: VERIFY OTP (+ 2FA IF ENABLED) & RESET MASTER PASSWORD
  if (action === 'reset_password_with_otp') {
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    if (isLoginLocked(clientIp)) {
      return res.status(429).json({
        success: false,
        message: 'Too many failed attempts. Password reset temporarily locked for 15 minutes.'
      });
    }

    const rawBody = req.body || {};
    let cleanUsername = '';
    let cleanOtp = '';
    let cleanToken = '';
    let cleanTwoFactor = '';
    try {
      const safeMeta = sanitizeObject({
        username: rawBody.username,
        otp: rawBody.otp,
        resetToken: rawBody.resetToken,
        twoFactorCode: rawBody.twoFactorCode
      });
      cleanUsername = safeMeta.username ? String(safeMeta.username).trim() : '';
      cleanOtp = safeMeta.otp ? String(safeMeta.otp).trim() : '';
      cleanToken = safeMeta.resetToken ? String(safeMeta.resetToken).trim() : '';
      cleanTwoFactor = safeMeta.twoFactorCode ? String(safeMeta.twoFactorCode).trim() : '';
    } catch (sErr) {
      return res.status(400).json({ success: false, message: 'Invalid characters in reset request.' });
    }

    const cleanNew = String(rawBody.newPassword || '').trim();

    if (!cleanUsername || !cleanOtp || !cleanToken || !cleanNew) {
      return res.status(400).json({ success: false, message: 'Username, 6-digit OTP, reset token, and new password are required.' });
    }
    if (!/^\d{6}$/.test(cleanOtp)) {
      return res.status(400).json({ success: false, message: 'OTP must be a valid 6-digit code.' });
    }
    if (cleanNew.length < 10 || cleanNew.length > 128) {
      return res.status(400).json({ success: false, message: 'New password must be between 10 and 128 characters.' });
    }

    if (!config.admin_username || cleanUsername.toLowerCase() !== config.admin_username.toLowerCase()) {
      recordFailedLogin(clientIp);
      return res.status(400).json({ success: false, message: 'Invalid admin username.' });
    }

    const recoveryEmail = getAuthorizedRecoveryEmail(config);
    if (!recoveryEmail) {
      return res.status(503).json({ success: false, message: 'Admin recovery email is not configured on the server.' });
    }

    const tokenMatch = cleanToken.match(/^([a-f0-9]{64})\.(\d+)$/i);
    if (!tokenMatch) {
      recordFailedLogin(clientIp);
      return res.status(400).json({ success: false, message: 'Invalid reset token format. Please request a new OTP.' });
    }

    const providedSig = tokenMatch[1].toLowerCase();
    const tokenExpiresAt = parseInt(tokenMatch[2], 10);

    const tokenHash = crypto.createHash('sha256').update(cleanToken).digest('hex');
    const usedTokens = Array.isArray(config.used_reset_tokens) ? config.used_reset_tokens : [];
    if (usedTokens.includes(tokenHash)) {
      return res.status(409).json({ success: false, message: 'This reset code has already been used. Please request a new OTP.' });
    }

    const activeReset = config.active_reset;
    if (!activeReset || !activeReset.nonce || !activeReset.expires_at) {
      return res.status(400).json({ success: false, message: 'No active reset request found. Please request a new OTP.' });
    }

    if (Date.now() > tokenExpiresAt || Date.now() > activeReset.expires_at || tokenExpiresAt !== activeReset.expires_at) {
      delete config.active_reset;
      await saveAdminConfig(supabase, config);
      return res.status(400).json({ success: false, message: 'Reset OTP has expired. Please request a new code.' });
    }

    const expectedSig = computeAdminResetSig(config, recoveryEmail, activeReset.nonce, cleanOtp, tokenExpiresAt);
    const sigMatch = /^[a-f0-9]{64}$/i.test(providedSig) &&
      crypto.timingSafeEqual(Buffer.from(providedSig, 'hex'), Buffer.from(expectedSig, 'hex'));

    if (!sigMatch) {
      recordFailedLogin(clientIp);
      activeReset.attempts = (activeReset.attempts || 0) + 1;
      const exhausted = activeReset.attempts >= 5;
      if (exhausted) delete config.active_reset;
      await saveAdminConfig(supabase, config);
      await writeAuditLog(supabase, config.admin_username, 'reset_password_failed', clientIp, null, { reason: 'bad_otp', exhausted });
      return res.status(exhausted ? 429 : 400).json({
        success: false,
        message: exhausted
          ? 'Too many incorrect OTP attempts. This code has been invalidated; request a new OTP.'
          : 'Invalid 6-digit OTP code.'
      });
    }

    if (config.two_factor_enabled && config.two_factor_secret) {
      if (!cleanTwoFactor || !verifyTOTP(cleanTwoFactor, config.two_factor_secret)) {
        recordFailedLogin(clientIp);
        activeReset.attempts = (activeReset.attempts || 0) + 1;
        const exhausted = activeReset.attempts >= 5;
        if (exhausted) delete config.active_reset;
        await saveAdminConfig(supabase, config);
        await writeAuditLog(supabase, config.admin_username, 'reset_password_failed_2fa', clientIp, null, { exhausted });
        return res.status(exhausted ? 429 : 401).json({
          success: false,
          require2FA: true,
          message: exhausted
            ? 'Too many failed 2FA attempts. Reset code invalidated; request a new OTP.'
            : 'Valid 6-digit Google Authenticator code is required to reset the password.'
        });
      }
    }

    config.used_reset_tokens = [tokenHash, ...usedTokens].slice(0, 20);
    delete config.active_reset;
    config.admin_password_hash = hashPassword(cleanNew);
    delete config.admin_password;
    config.token_version = (config.token_version || 1) + 1;
    config.jwt_secret = crypto.randomBytes(32).toString('hex');
    clearFailedLogin(clientIp);

    await saveAdminConfig(supabase, config);
    await writeAuditLog(supabase, config.admin_username, 'reset_password_with_otp_success', clientIp, null, {});

    try {
      await sendAdminEmail(
        recoveryEmail,
        'Security Alert: GIGACHAIN Admin Password Was Reset',
        `<div style="font-family:sans-serif;background:#0f172a;color:#f8fafc;padding:24px;border-radius:12px;">
          <h2 style="color:#fbbf24;margin-top:0;">Admin Password Reset Confirmed</h2>
          <p>The password for Superadmin account <strong>${escapeEmailHtml(config.admin_username)}</strong> was just reset.</p>
          <p style="font-size:13px;color:#94a3b8;">Time: ${new Date().toISOString()}<br>IP: ${escapeEmailHtml(clientIp)}</p>
          <p style="font-size:12px;color:#fca5a5;">All previous admin sessions have been revoked. If you did NOT perform this action, lock your Vercel &amp; Supabase credentials immediately.</p>
        </div>`
      );
    } catch (e) { }

    return res.status(200).json({
      success: true,
      message: 'Admin password reset successfully! All old sessions revoked. Please login with your new password.'
    });
  }

  // ─── AUTHENTICATION SHIELD ──────────────────────────────────────────────────
  const authHeader = req.headers.authorization || '';
  const bearerToken = authHeader.replace(/^Bearer\s+/i, '').trim();
  const session = verifyToken(bearerToken, config);

  if (!session) {
    return res.status(401).json({ success: false, message: 'Unauthorized. Session expired or invalid.' });
  }

  if (req.method === 'POST' && req.body && action !== 'change_password' && action !== 'create_staff' && action !== 'update_recovery_email') {
    try {
      req.body = sanitizeObject(req.body);
    } catch (sErr) {
      return res.status(400).json({ error: 'Invalid characters in request payload.' });
    }
  }

  const isSuperAdmin = session.role === 'superadmin';
  const hasPerm = (perm) => isSuperAdmin || (session.permissions && session.permissions.includes(perm));

  try {
    // ─── 3. Verify Session ──────────────────────────────────────────────────
    if (action === 'verify_session') {
      const recoveryEmail = getAuthorizedRecoveryEmail(config);
      const lockedByEnv = !!(process.env.ADMIN_RECOVERY_EMAIL || '').trim();
      return res.status(200).json({
        success: true,
        session: {
          username: session.sub,
          name: session.name,
          role: session.role,
          permissions: session.permissions,
          twoFactorEnabled: !!config.two_factor_enabled,
          recoveryEmailConfigured: !!recoveryEmail,
          recoveryEmailMasked: recoveryEmail ? maskEmail(recoveryEmail) : '',
          recoveryEmailLockedByEnv: lockedByEnv
        }
      });
    }

    // ─── 4B. Update Admin Recovery Email (Superadmin only) ───────────────────
    if (action === 'update_recovery_email') {
      if (!isSuperAdmin) return res.status(403).json({ success: false, message: 'Only Superadmin can configure recovery email.' });
      if ((process.env.ADMIN_RECOVERY_EMAIL || '').trim()) {
        return res.status(400).json({
          success: false,
          message: 'Recovery email is locked by the ADMIN_RECOVERY_EMAIL Vercel environment variable.'
        });
      }

      const { recoveryEmail, currentPassword, twoFactorCode } = req.body || {};
      const cleanEmail = String(recoveryEmail || '').trim().toLowerCase();
      const cleanCurrent = String(currentPassword || '').trim();

      if (!cleanCurrent || !cleanEmail) {
        return res.status(400).json({ success: false, message: 'Current password and valid recovery email are required.' });
      }
      if (!isValidEmail(cleanEmail) || isDisposableOrTestEmail(cleanEmail)) {
        return res.status(400).json({ success: false, message: 'Please enter a valid non-disposable recovery email address.' });
      }

      const storedPass = config.admin_password_hash || config.admin_password;
      if (!verifyPassword(cleanCurrent, storedPass)) {
        await writeAuditLog(supabase, session.sub, 'update_recovery_email_failed', clientIp, null, { reason: 'bad_password' });
        return res.status(400).json({ success: false, message: 'Current password is incorrect.' });
      }

      if (config.two_factor_enabled && config.two_factor_secret) {
        if (!twoFactorCode || !verifyTOTP(String(twoFactorCode).trim(), config.two_factor_secret)) {
          return res.status(401).json({ success: false, message: 'Valid 6-digit Google Authenticator code required.' });
        }
      }

      const oldMasked = config.admin_recovery_email ? maskEmail(config.admin_recovery_email) : 'none';
      config.admin_recovery_email = cleanEmail;
      await saveAdminConfig(supabase, config);
      await writeAuditLog(supabase, session.sub, 'update_recovery_email', clientIp, null, { old: oldMasked, next: maskEmail(cleanEmail) });

      return res.status(200).json({
        success: true,
        recoveryEmailMasked: maskEmail(cleanEmail),
        message: `Admin recovery email updated to ${maskEmail(cleanEmail)}.`
      });
    }

    // ─── 4. Change Password (Superadmin only) ────────────────────────────────
    if (action === 'change_password') {
      if (!isSuperAdmin) return res.status(403).json({ success: false, message: 'Only Superadmin can change the master password.' });
      const { currentPassword, newPassword } = req.body || {};

      const cleanCurrent = String(currentPassword || '').trim();
      const cleanNew = String(newPassword || '').trim();

      if (!cleanCurrent || !cleanNew) {
        return res.status(400).json({ success: false, message: 'Please enter both current and new password.' });
      }

      const storedPass = config.admin_password_hash || config.admin_password;
      if (!verifyPassword(cleanCurrent, storedPass)) {
        await writeAuditLog(supabase, session.sub, 'change_password_failed', clientIp, null, { reason: 'wrong_current_password' });
        return res.status(400).json({ success: false, message: 'Current password is incorrect.' });
      }

      if (cleanNew.length < 10 || cleanNew.length > 128) {
        return res.status(400).json({ success: false, message: 'New password must be between 10 and 128 characters.' });
      }

      if (cleanNew === cleanCurrent) {
        return res.status(400).json({ success: false, message: 'New password must be different from your current password.' });
      }

      config.admin_password_hash = hashPassword(cleanNew);
      delete config.admin_password;
      config.token_version = (config.token_version || 1) + 1;
      config.jwt_secret = crypto.randomBytes(32).toString('hex');
      await saveAdminConfig(supabase, config);
      await writeAuditLog(supabase, session.sub, 'change_password', clientIp, null, {});

      return res.status(200).json({ success: true, message: 'Admin password updated successfully! Please login with your new password.' });
    }

    // ─── 5. Google 2FA: Setup, Enable, Disable ──────────────────────────────
    if (action === 'setup_2fa') {
      if (!isSuperAdmin) return res.status(403).json({ error: 'Forbidden' });
      const secret = generateBase32Secret(16);
      const issuer = 'Chainviora';
      const label = encodeURIComponent(config.admin_username || 'Gigaadmin');
      const otpauth = `otpauth://totp/${encodeURIComponent(issuer)}:${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}`;

      return res.status(200).json({ success: true, secret, otpauth_url: otpauth });
    }

    if (action === 'enable_2fa') {
      if (!isSuperAdmin) return res.status(403).json({ error: 'Forbidden' });
      const { secret, code } = req.body || {};

      if (!verifyTOTP(code, secret)) {
        return res.status(400).json({ success: false, message: 'Invalid 6-digit verification code. Please check your authenticator app.' });
      }

      config.two_factor_enabled = true;
      config.two_factor_secret = secret;
      config.token_version = (config.token_version || 1) + 1;
      await saveAdminConfig(supabase, config);
      await writeAuditLog(supabase, session.sub, 'enable_2fa', clientIp, null, {});

      return res.status(200).json({ success: true, message: 'Google Authenticator 2FA activated successfully!' });
    }

    if (action === 'disable_2fa') {
      if (!isSuperAdmin) return res.status(403).json({ error: 'Forbidden' });
      const { code } = req.body || {};

      if (config.two_factor_enabled && config.two_factor_secret) {
        if (!verifyTOTP(code, config.two_factor_secret)) {
          return res.status(400).json({ success: false, message: 'Invalid 6-digit code. Cannot disable 2FA.' });
        }
      }

      config.two_factor_enabled = false;
      config.two_factor_secret = null;
      config.token_version = (config.token_version || 1) + 1;
      await saveAdminConfig(supabase, config);
      await writeAuditLog(supabase, session.sub, 'disable_2fa', clientIp, null, {});

      return res.status(200).json({ success: true, message: 'Google Authenticator 2FA disabled.' });
    }

    // ─── 6. Overview & Stats ────────────────────────────────────────────────
    if (action === 'get_overview') {
      const [profilesRes, txsRes] = await Promise.all([
        supabase.from('profiles').select('id, usdt_balance, giga_balance, lifetime_profit'),
        supabase.from('transactions').select('type, amount_usdt, amount_giga, status, created_at')
      ]);

      const profiles = profilesRes.data || [];
      const txs = (txsRes.data || []).filter(t => t.type !== 'admin_config');

      let totalVaultUSDT = 0;
      let totalGigaHeld = 0;
      let totalProfitsPaid = 0;

      profiles.forEach(p => {
        totalVaultUSDT += parseFloat(p.usdt_balance || 0);
        totalGigaHeld += parseFloat(p.giga_balance || 0);
        totalProfitsPaid += parseFloat(p.lifetime_profit || 0);
      });

      const deposits = txs.filter(t => t.type === 'deposit');
      const withdrawals = txs.filter(t => t.type === 'withdrawal');
      const buys = txs.filter(t => t.type === 'buy_giga' || t.type === 'giga_buy');
      const sells = txs.filter(t => t.type === 'sell_giga' || t.type === 'giga_sell');

      return res.status(200).json({
        success: true,
        stats: {
          totalUsers: profiles.length,
          totalVaultUSDT,
          totalGigaHeld,
          totalProfitsPaid,
          totalDeposited: deposits.reduce((s, t) => s + parseFloat(t.amount_usdt || 0), 0),
          totalWithdrawn: withdrawals.reduce((s, t) => s + parseFloat(t.amount_usdt || 0), 0),
          pendingWithdrawalsCount: withdrawals.filter(w => w.status === 'pending').length,
          totalBuysCount: buys.length,
          totalSellsCount: sells.length
        }
      });
    }

    // ─── 7. Users Management ────────────────────────────────────────────────
    if (action === 'get_users') {
      if (!hasPerm('users')) return res.status(403).json({ error: 'Access denied to Users' });

      const { data, error } = await supabase
        .from('profiles')
        .select('*')
        .order('created_at', { ascending: false });

      if (error) throw error;

      const refMap = {};
      (data || []).forEach(p => {
        if (p.referred_by) {
          const code = p.referred_by.trim().toUpperCase();
          if (!refMap[code]) refMap[code] = [];
          refMap[code].push(p);
        }
      });

      const formatted = (data || []).map(p => {
        const syncState = (p.deposit_addresses && p.deposit_addresses.sync_state) || {};
        const myCode = p.referral_code ? p.referral_code.trim().toUpperCase() : null;
        const invited = (myCode && refMap[myCode]) ? refMap[myCode] : [];

        const credUsers = syncState.credited_referral_users || {};
        const credBonus = Object.values(credUsers).reduce((sum, item) => sum + (parseFloat(item.amount) || 5.00), 0);
        let qualBonus = 0;
        invited.forEach(inv => {
          if (parseFloat(inv.usdt_balance || 0) >= 30) qualBonus += 5.00;
        });

        return {
          id: p.id,
          email: p.email,
          username: p.username || syncState.username || 'GIGA Member',
          full_name: p.full_name || 'Member',
          usdt_balance: parseFloat(p.usdt_balance || 0),
          giga_balance: parseFloat(p.giga_balance || 0),
          lifetime_profit: parseFloat(p.lifetime_profit || 0),
          referral_bonus: Math.max(credBonus, qualBonus),
          referral_count: invited.length,
          referral_code: p.referral_code || null,
          referred_by: p.referred_by || null,
          created_at: p.created_at,
          status: syncState.account_status || 'active',
          pending_sells: Array.isArray(syncState.pending_sells) ? syncState.pending_sells.length : 0
        };
      });

      return res.status(200).json({ success: true, users: formatted });
    }

    if (action === 'update_user_balance') {
      if (!hasPerm('users')) return res.status(403).json({ error: 'Access denied' });
      const { userId, usdt_balance, giga_balance, lifetime_profit, note } = req.body || {};

      if (!userId) return res.status(400).json({ error: 'userId required' });

      const { data: profile } = await supabase.from('profiles').select('*').eq('id', userId).maybeSingle();
      if (!profile) return res.status(404).json({ error: 'User not found' });

      const newUsdt = parseFloat(usdt_balance !== undefined ? usdt_balance : profile.usdt_balance);
      const newGiga = parseFloat(giga_balance !== undefined ? giga_balance : profile.giga_balance);
      const newProfit = parseFloat(lifetime_profit !== undefined ? lifetime_profit : profile.lifetime_profit);

      if (!Number.isFinite(newUsdt) || !Number.isFinite(newGiga) || !Number.isFinite(newProfit) || newUsdt < 0 || newGiga < 0 || newProfit < 0 || newUsdt > 1000000 || newProfit > 1000000) {
        return res.status(400).json({ error: 'Invalid balance values' });
      }

      const existingMap = profile.deposit_addresses || {};
      const existingSync = existingMap.sync_state || {};

      await supabase
        .from('profiles')
        .update({
          usdt_balance: newUsdt,
          giga_balance: newGiga,
          lifetime_profit: newProfit,
          deposit_addresses: {
            ...existingMap,
            sync_state: {
              ...existingSync,
              usdt_balance: newUsdt,
              giga_balance: newGiga,
              lifetime_profit: newProfit
            }
          },
          last_updated: new Date().toISOString()
        })
        .eq('id', userId);

      await supabase.from('transactions').insert({
        user_id: userId,
        type: 'admin_adjustment',
        amount_usdt: newUsdt,
        amount_giga: newGiga,
        tx_hash: '0x' + crypto.randomBytes(32).toString('hex'),
        status: 'completed',
        notes: `Admin (${session.sub}) adjusted balance: USDT $${newUsdt}, GIGA ${newGiga}, Profit $${newProfit}. Reason: ${note || 'Manual Adjustment'}`,
        created_at: new Date().toISOString()
      });

      await writeAuditLog(supabase, session.sub, 'update_user_balance', clientIp, userId, { newUsdt, newGiga, newProfit, note });
      return res.status(200).json({ success: true, message: 'User balances updated successfully!' });
    }

    if (action === 'toggle_user_status') {
      if (!hasPerm('users')) return res.status(403).json({ error: 'Access denied' });
      const { userId, status } = req.body || {};
      const newStatus = status === 'suspended' ? 'suspended' : 'active';

      const { data: profile } = await supabase.from('profiles').select('*').eq('id', userId).maybeSingle();
      if (!profile) return res.status(404).json({ error: 'User not found' });

      const existingMap = profile.deposit_addresses || {};
      const existingSync = existingMap.sync_state || {};

      await supabase
        .from('profiles')
        .update({
          deposit_addresses: {
            ...existingMap,
            sync_state: {
              ...existingSync,
              account_status: newStatus
            }
          }
        })
        .eq('id', userId);

      await writeAuditLog(supabase, session.sub, 'toggle_user_status', clientIp, userId, { status: newStatus });
      return res.status(200).json({ success: true, status: newStatus });
    }

    // ─── 8. Real-time Deposits Monitoring ───────────────────────────────────
    if (action === 'get_deposits') {
      if (!hasPerm('deposits')) return res.status(403).json({ error: 'Access denied to Deposits' });

      const [txsRes, profilesRes] = await Promise.all([
        supabase
          .from('transactions')
          .select('*')
          .eq('type', 'deposit')
          .order('created_at', { ascending: false })
          .limit(100),
        supabase.from('profiles').select('id, email, username, full_name')
      ]);

      const userMap = {};
      (profilesRes.data || []).forEach(p => { userMap[p.id] = p; });

      const deposits = (txsRes.data || []).map(t => {
        const u = userMap[t.user_id] || {};
        return {
          id: t.id,
          user_id: t.user_id,
          email: u.email || 'Unknown',
          username: u.username || 'GIGA Member',
          amount: parseFloat(t.amount_usdt || 0),
          network: 'USDT (BEP20 - BNB Smart Chain)',
          tx_hash: t.tx_hash || '0x...',
          status: t.status || 'completed',
          notes: t.notes || '',
          created_at: t.created_at
        };
      });

      return res.status(200).json({ success: true, deposits });
    }

    // ─── 9. Real-time Withdrawals Monitoring & Processing ───────────────────
    if (action === 'get_withdrawals') {
      if (!hasPerm('withdrawals')) return res.status(403).json({ error: 'Access denied to Withdrawals' });

      const [txsRes, profilesRes] = await Promise.all([
        supabase
          .from('transactions')
          .select('*')
          .eq('type', 'withdrawal')
          .order('created_at', { ascending: false })
          .limit(100),
        supabase.from('profiles').select('id, email, username, usdt_balance')
      ]);

      const userMap = {};
      (profilesRes.data || []).forEach(p => { userMap[p.id] = p; });

      const withdrawals = (txsRes.data || []).map(t => {
        const u = userMap[t.user_id] || {};
        const amount = parseFloat(t.amount_usdt || 0);
        const fee = amount * 0.06;
        const receive = Math.max(0, amount - fee);

        let destAddress = 'BEP20 Wallet';
        if (t.notes) {
          const match = t.notes.match(/0x[a-fA-F0-9]{40}/i) || t.notes.match(/Address:\s*([^\s|]+)/i);
          if (match) destAddress = match[1] || match[0];
        }

        return {
          id: t.id,
          user_id: t.user_id,
          email: u.email || 'Unknown',
          username: u.username || 'GIGA Member',
          user_balance: u.usdt_balance || 0,
          amount,
          fee,
          receive,
          destination: destAddress,
          tx_hash: t.tx_hash || 'Pending Confirmation',
          status: t.status || 'pending',
          notes: t.notes || '',
          created_at: t.created_at
        };
      });

      return res.status(200).json({ success: true, withdrawals });
    }

    if (action === 'process_withdrawal') {
      if (!hasPerm('withdrawals')) return res.status(403).json({ error: 'Access denied' });
      const { transactionId, status, txHash, refundReason } = req.body || {};

      if (!transactionId || !['approved', 'completed', 'rejected'].includes(status)) {
        return res.status(400).json({ error: 'Valid transactionId and status required' });
      }

      const { data: tx } = await supabase.from('transactions').select('*').eq('id', transactionId).eq('type', 'withdrawal').maybeSingle();
      if (!tx) return res.status(404).json({ error: 'Withdrawal not found' });

      // Prevent duplicate processing or double-refunds on already finalized withdrawals
      if (tx.status === 'completed' || tx.status === 'rejected') {
        return res.status(409).json({ error: `Withdrawal is already finalized (${tx.status}).` });
      }

      const { data: userProf } = await supabase.from('profiles').select('*').eq('id', tx.user_id).maybeSingle();
      const finalTxHash = (txHash && /^0x[a-fA-F0-9]{64}$/.test(String(txHash).trim()))
        ? String(txHash).trim()
        : (tx.tx_hash || ('0x' + crypto.randomBytes(32).toString('hex')));
      const dbStatus = status === 'rejected' ? 'rejected' : 'completed';
      const approvedAtIso = dbStatus === 'completed' ? new Date().toISOString() : null;

      if (status === 'rejected') {
        const refundAmt = parseFloat(tx.amount_usdt || 0);
        if (userProf && refundAmt > 0) {
          const curProfit = parseFloat(userProf.lifetime_profit || 0);
          await supabase.from('profiles').update({ lifetime_profit: parseFloat((curProfit + refundAmt).toFixed(2)) }).eq('id', tx.user_id);
        }
      }

      const approvalNote = approvedAtIso ? ` | ApprovedAt: ${approvedAtIso}` : '';
      const { data: lockedTx } = await supabase
        .from('transactions')
        .update({
          status: dbStatus,
          tx_hash: finalTxHash,
          notes: `${tx.notes || ''} | Admin (${session.sub}): ${status}${refundReason ? ' (' + refundReason + ')' : ''}${approvalNote}`
        })
        .eq('id', transactionId)
        .in('status', ['pending', 'confirmed'])
        .select('id');

      if (!lockedTx || lockedTx.length === 0) {
        return res.status(409).json({ error: 'Withdrawal status already updated concurrently.' });
      }

      if (userProf) {
        const profMap = (userProf.deposit_addresses && typeof userProf.deposit_addresses === 'object') ? userProf.deposit_addresses : {};
        const syncState = profMap.sync_state || {};
        const activities = Array.isArray(syncState.activities) ? [...syncState.activities] : [];

        let activityUpdated = false;
        const updatedActivities = activities.map(act => {
          const matchHash = act.txHash && tx.tx_hash && act.txHash.toLowerCase() === tx.tx_hash.toLowerCase();
          const matchPending = act.status === 'Pending' && act.type && act.type.toLowerCase().includes('withdraw') &&
            Math.abs((parseFloat(act.rawAmount) || parseFloat(act.amount) || 0) - parseFloat(tx.amount_usdt || 0)) < 0.05;

          if (matchHash || matchPending) {
            activityUpdated = true;
            return {
              ...act,
              status: dbStatus === 'rejected' ? 'Rejected' : 'Completed',
              txHash: finalTxHash,
              ...(approvedAtIso ? { completedAt: act.completedAt || approvedAtIso } : {})
            };
          }
          return act;
        });

        if (activityUpdated) {
          try {
            await supabase.from('profiles').update({
              deposit_addresses: {
                ...profMap,
                sync_state: {
                  ...syncState,
                  activities: updatedActivities
                }
              }
            }).eq('id', userProf.id);
          } catch (e) { }
        }
      }

      await writeAuditLog(supabase, session.sub, 'process_withdrawal', clientIp, transactionId, {
        userId: tx.user_id,
        status: dbStatus,
        amount: tx.amount_usdt
      });

      if (userProf && userProf.email && dbStatus === 'completed') {
        try {
          const amount = parseFloat(tx.amount_usdt || 0);
          const fee = amount * 0.06;
          const receive = Math.max(0, amount - fee);
          const destMatch = (tx.notes || '').match(/Address:\s*([^\s|]+)/i) || (tx.notes || '').match(/0x[a-fA-F0-9]{40}/i);
          const destination = destMatch ? (destMatch[1] || destMatch[0]) : 'Your BEP20 Wallet';
          const username = userProf.username || 'Valued Member';
          const emailSubject = `Withdrawal Approved: $${receive.toFixed(2)} USDT Sent to Your Wallet`;
          const emailHtml = `
            <!DOCTYPE html>
            <html>
            <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
            <body style="margin:0;padding:0;background-color:#0b0f19;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#f8fafc;">
              <div style="max-width:580px;margin:30px auto;background:#0f172a;border:1px solid #1e293b;border-radius:16px;overflow:hidden;box-shadow:0 20px 40px rgba(0,0,0,0.5);">
                <div style="background:linear-gradient(135deg,#0f172a 0%,#1e1b4b 100%);padding:32px 30px;text-align:center;border-bottom:1px solid #334155;">
                  <div style="display:inline-block;padding:8px 18px;background:rgba(245,158,11,0.1);border:1px solid rgba(245,158,11,0.3);border-radius:30px;margin-bottom:14px;">
                    <span style="font-size:12px;font-weight:800;color:#fbbf24;letter-spacing:1px;text-transform:uppercase;">GIGACHAIN Official Settlement</span>
                  </div>
                  <h1 style="margin:0;font-size:22px;font-weight:800;color:#ffffff;">Withdrawal Approved &amp; Processed &#x2705;</h1>
                  <p style="margin:6px 0 0;font-size:13px;color:#94a3b8;">Your payout has been verified and dispatched on-chain</p>
                </div>
                <div style="padding:28px 24px;">
                  <p style="font-size:15px;color:#cbd5e1;line-height:1.6;margin-top:0;">Hello <strong>${username}</strong>,</p>
                  <p style="font-size:14px;color:#94a3b8;line-height:1.6;">Your withdrawal request has been approved and processed on the <strong>BNB Smart Chain (BEP20)</strong> network.</p>
                  <div style="background:#022c22;border:1px solid #059669;border-radius:12px;padding:18px;text-align:center;margin:20px 0;">
                    <div style="font-size:11px;font-weight:700;color:#6ee7b7;text-transform:uppercase;letter-spacing:1px;">Net Dispatched to Your Wallet</div>
                    <div style="font-size:30px;font-weight:900;color:#34d399;margin:6px 0;font-family:monospace;">$${receive.toFixed(2)} USDT</div>
                    <div style="font-size:12px;color:#a7f3d0;">Gross Amount: $${amount.toFixed(2)} USDT &bull; Network Fee (6%): $${fee.toFixed(2)} USDT</div>
                  </div>
                  <div style="background:#0b1120;border:1px solid #1e293b;border-radius:12px;padding:16px;margin-bottom:20px;">
                    <table style="width:100%;border-collapse:collapse;font-size:13px;">
                      <tr><td style="padding:7px 0;color:#64748b;font-weight:600;">Status:</td><td style="padding:7px 0;text-align:right;color:#34d399;font-weight:700;"><span style="background:rgba(16,185,129,0.15);border:1px solid rgba(16,185,129,0.3);padding:2px 8px;border-radius:12px;">COMPLETED</span></td></tr>
                      <tr><td style="padding:7px 0;color:#64748b;font-weight:600;border-top:1px solid #1e293b;">Asset &amp; Network:</td><td style="padding:7px 0;text-align:right;color:#f8fafc;font-weight:600;border-top:1px solid #1e293b;">USDT (BEP20 - BNB Smart Chain)</td></tr>
                      <tr><td style="padding:7px 0;color:#64748b;font-weight:600;border-top:1px solid #1e293b;">Destination Wallet:</td><td style="padding:7px 0;text-align:right;font-family:monospace;font-size:11px;color:#fbbf24;word-break:break-all;border-top:1px solid #1e293b;">${destination}</td></tr>
                      <tr><td style="padding:7px 0;color:#64748b;font-weight:600;border-top:1px solid #1e293b;">Blockchain Tx Hash:</td><td style="padding:7px 0;text-align:right;font-family:monospace;font-size:11px;color:#818cf8;word-break:break-all;border-top:1px solid #1e293b;">${finalTxHash}</td></tr>
                    </table>
                  </div>
                  <p style="font-size:12px;color:#64748b;line-height:1.5;">Funds have been transferred. Depending on BSC block confirmations, tokens will reflect in your wallet in 1-3 minutes.</p>
                  <div style="margin-top:24px;text-align:center;">
                    <a href="https://www.chainviora.com/dashboard.html" style="display:inline-block;background:linear-gradient(135deg,#f59e0b 0%,#d97706 100%);color:#0f172a;font-weight:800;font-size:13px;padding:11px 24px;border-radius:10px;text-decoration:none;">View Dashboard</a>
                  </div>
                </div>
                <div style="background:#090d16;padding:16px;text-align:center;border-top:1px solid #1e293b;font-size:11px;color:#475569;">&copy; 2026 GIGACHAIN Network. All Rights Reserved. &bull; www.chainviora.com</div>
              </div>
            </body>
            </html>`;

          let sendRes = await sendResendEmail({
            from: 'Chainviora Support <support@chainviora.com>',
            to: userProf.email,
            subject: emailSubject,
            html: emailHtml
          });
          if (sendRes.status === 403 && sendRes.data?.message?.includes('not verified')) {
            await sendResendEmail({
              from: 'Chainviora Security <onboarding@resend.dev>',
              to: userProf.email,
              subject: emailSubject,
              html: emailHtml
            });
          }
        } catch (mailErr) {
          console.warn('Withdrawal approval email error:', mailErr.message);
        }
      }

      return res.status(200).json({ success: true, message: `Withdrawal marked as ${status}` });
    }

    // ─── 10. Real-time GIGA Buy & Sell Monitoring ───────────────────────────
    if (action === 'get_trades') {
      if (!hasPerm('trades')) return res.status(403).json({ error: 'Access denied to Trades' });

      const [txsRes, profilesRes] = await Promise.all([
        supabase
          .from('transactions')
          .select('*')
          .in('type', ['buy_giga', 'sell_giga', 'giga_buy', 'giga_sell', 'sell_complete'])
          .order('created_at', { ascending: false })
          .limit(200),
        supabase.from('profiles').select('id, email, username, giga_balance, usdt_balance, lifetime_profit, deposit_addresses, created_at')
      ]);

      const userMap = {};
      const allPendingSells = [];
      const perUserGiga = [];

      let totalGigaBought = 0;
      let totalGigaInWallets = 0;
      let totalPendingSellValue = 0;
      let totalProfitPaid = 0;

      (profilesRes.data || []).forEach(p => {
        userMap[p.id] = p;
        const syncState = (p.deposit_addresses && p.deposit_addresses.sync_state) || {};
        const pendingSells = Array.isArray(syncState.pending_sells) ? syncState.pending_sells : [];
        const gigaBal = parseFloat(p.giga_balance || 0);
        const profit = parseFloat(p.lifetime_profit || 0);

        totalGigaInWallets += gigaBal;
        totalProfitPaid += profit;

        pendingSells.forEach(s => {
          const amt = parseFloat(s.amount || 1);
          const matched = parseInt(s.matchedBuyers || 0, 10);
          if (s.status === 'Pending' && matched < 3) {
            totalPendingSellValue += amt * 50;
            allPendingSells.push({
              id: s.orderId || s.id || 'ORDER',
              orderId: s.orderId || s.id || 'ORDER',
              amount: amt,
              matchedBuyers: matched,
              requiredBuyers: 3,
              status: 'Pending',
              email: p.email,
              username: p.username || 'Member',
              queued_at: s.created_at || s.time || null
            });
          }
        });

        const totalGigaThisUser = gigaBal + pendingSells.reduce((sum, s) => sum + parseFloat(s.amount || 1), 0);
        if (totalGigaThisUser > 0 || profit > 0 || pendingSells.length > 0) {
          perUserGiga.push({
            id: p.id,
            email: p.email,
            username: p.username || 'GIGA Member',
            giga_in_wallet: gigaBal,
            giga_in_sell_queue: pendingSells.length,
            giga_total: totalGigaThisUser,
            lifetime_profit: profit,
            usdt_balance: parseFloat(p.usdt_balance || 0),
            joined: p.created_at
          });
          totalGigaBought += totalGigaThisUser;
        }
      });

      perUserGiga.sort((a, b) => b.giga_total - a.giga_total);

      const trades = (txsRes.data || []).map(t => {
        const u = userMap[t.user_id] || {};
        const isBuy = t.type.includes('buy');
        return {
          id: t.id,
          user_id: t.user_id,
          type: isBuy ? 'BUY' : 'SELL',
          email: u.email || 'Unknown',
          username: u.username || 'Member',
          amount_giga: parseFloat(t.amount_giga || 1),
          amount_usdt: parseFloat(t.amount_usdt || (isBuy ? 30.00 : 50.00)),
          tx_hash: t.tx_hash,
          status: t.status || 'completed',
          notes: t.notes || '',
          created_at: t.created_at
        };
      });

      const txBuys = txsRes.data ? txsRes.data.filter(t => t.type.includes('buy')) : [];
      const txBuyGigaTotal = txBuys.reduce((sum, t) => sum + parseFloat(t.amount_giga || 1), 0);

      const poolOverrides = (config && config.giga_pool_overrides) || {};
      const gigaPool = [];
      for (let i = 1; i <= 100; i++) {
        const id = `GIGA-${String(i).padStart(3, '0')}`;
        const order = allPendingSells[i - 1] || null;
        const ovr = poolOverrides[id] || {};

        let status = 'Available';
        let matchedBuyers = 0;
        const requiredBuyers = 3;
        let price = 30.00;
        let profit = 50.00;
        let ownerEmail = null;
        let ownerUsername = null;
        let orderId = null;

        if (order) {
          const m = parseInt(order.matchedBuyers || 0, 10);
          if (m < 3 && order.status !== 'Completed') {
            status = m === 2 ? 'Waiting 3rd Buyer' : (m === 1 ? 'Waiting 2nd Buyer' : 'In Sell Queue');
            matchedBuyers = m;
            price = parseFloat(order.price || 30.00);
            profit = parseFloat(order.profit || 50.00);
            ownerEmail = order.email;
            ownerUsername = order.username;
            orderId = order.orderId;
          }
        }

        if (ovr.status) status = ovr.status;
        if (ovr.price !== undefined) price = parseFloat(ovr.price);
        if (ovr.profit !== undefined) profit = parseFloat(ovr.profit);
        if (ovr.matchedBuyers !== undefined) matchedBuyers = parseInt(ovr.matchedBuyers, 10);
        if (ovr.ownerEmail !== undefined) ownerEmail = ovr.ownerEmail;
        if (ovr.ownerUsername !== undefined) ownerUsername = ovr.ownerUsername;
        if (ovr.orderId !== undefined) orderId = ovr.orderId;

        gigaPool.push({
          id,
          index: i,
          price,
          profit,
          status,
          matchedBuyers,
          requiredBuyers,
          remainingBuyers: Math.max(0, requiredBuyers - matchedBuyers),
          ownerEmail,
          ownerUsername,
          orderId
        });
      }

      return res.status(200).json({
        success: true,
        trades,
        pendingSellQueue: allPendingSells,
        perUserGiga,
        gigaPool,
        gigaStats: {
          totalGigaBought: Math.max(totalGigaBought, txBuyGigaTotal),
          totalGigaInWallets,
          totalInSellQueue: allPendingSells.length,
          totalPendingSellValue: parseFloat(totalPendingSellValue.toFixed(2)),
          totalProfitPaid: parseFloat(totalProfitPaid.toFixed(2)),
          totalBuyTxCount: txBuys.length,
          poolCapacity: 100,
          unitPrice: 30,
          sellPrice: 50
        }
      });
    }

    if (action === 'update_giga_unit') {
      if (!hasPerm('trades')) return res.status(403).json({ error: 'Access denied to Trades' });

      const { unitId, price, profit, status, matchedBuyers, ownerEmail, ownerUsername, orderId, reset } = req.body || {};
      if (!unitId) return res.status(400).json({ error: 'unitId is required (e.g. GIGA-001)' });

      config.giga_pool_overrides = config.giga_pool_overrides || {};

      if (reset) {
        delete config.giga_pool_overrides[unitId];
        await saveAdminConfig(supabase, config);
        await writeAuditLog(supabase, session.sub, 'reset_giga_unit', clientIp, unitId, {});
        return res.status(200).json({ success: true, message: `Unit ${unitId} reset to Available in 100 Pool.` });
      }

      const newMatched = parseInt(matchedBuyers !== undefined ? matchedBuyers : 0, 10);
      const isCompleted = status === 'Completed' || newMatched >= 3;

      if (isCompleted) {
        delete config.giga_pool_overrides[unitId];
      } else {
        config.giga_pool_overrides[unitId] = {
          price: parseFloat(price || 30.00),
          profit: parseFloat(profit || 50.00),
          status: status || (newMatched === 2 ? 'Waiting 3rd Buyer' : (newMatched === 1 ? 'Waiting 2nd Buyer' : (newMatched === 0 ? 'In Sell Queue' : 'Available'))),
          matchedBuyers: newMatched,
          requiredBuyers: 3,
          ownerEmail: ownerEmail || null,
          ownerUsername: ownerUsername || null,
          orderId: orderId || null,
          updated_at: new Date().toISOString()
        };
      }

      if (isCompleted && ownerEmail) {
        try {
          const { data: sellerProf } = await supabase.from('profiles').select('*').ilike('email', ownerEmail.trim().toLowerCase()).maybeSingle();
          if (sellerProf) {
            const sMap = (sellerProf.deposit_addresses && typeof sellerProf.deposit_addresses === 'object') ? sellerProf.deposit_addresses : {};
            const sSync = sMap.sync_state || {};
            const sPending = Array.isArray(sSync.pending_sells) ? sSync.pending_sells : [];

            const targetOrder = sPending.find(o => (orderId && o.orderId === orderId) || o.status === 'Pending');
            if (targetOrder) {
              targetOrder.status = 'Completed';
              targetOrder.matchedBuyers = 3;
              targetOrder.completedAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            }

            const currentUsdt = parseFloat(sellerProf.usdt_balance || 0);
            const currentProfit = parseFloat(sellerProf.lifetime_profit || 0);
            const payout = parseFloat(profit || 50.00);
            const newProfit = parseFloat((currentProfit + payout).toFixed(2));

            const sActivities = Array.isArray(sSync.activities) ? [...sSync.activities] : [];
            sActivities.unshift({
              id: 'profit_' + Date.now() + '_' + crypto.randomBytes(2).toString('hex'),
              time: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) + ', ' + new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
              type: 'Sell Profit',
              asset: 'USDT',
              amount: `+$${payout.toFixed(2)} USDT`,
              status: 'Completed',
              notes: `GIGA Unit ${unitId} (${orderId || 'Sell Queue'}) completed (3 of 3 buyers matched) — +$${payout.toFixed(2)} Profit credited`,
              rawAmount: payout,
              orderId: orderId || unitId
            });

            await supabase.from('profiles').update({
              usdt_balance: currentUsdt,
              lifetime_profit: newProfit,
              deposit_addresses: {
                ...sMap,
                sync_state: {
                  ...sSync,
                  usdt_balance: currentUsdt,
                  lifetime_profit: newProfit,
                  total_giga_sold: (parseInt(sSync.total_giga_sold || 0, 10)) + 1,
                  pending_sells: sPending,
                  activities: sActivities.slice(0, 50)
                }
              },
              last_updated: new Date().toISOString()
            }).eq('id', sellerProf.id);

            await supabase.from('transactions').insert({
              user_id: sellerProf.id,
              type: 'sell_giga',
              amount_usdt: payout,
              amount_giga: 1.0000,
              tx_hash: '0x' + crypto.randomBytes(32).toString('hex'),
              order_id: orderId || unitId,
              status: 'completed',
              notes: `Admin (${session.sub}) completed Unit ${unitId} — +$${payout.toFixed(2)} profit credited to ${ownerEmail}`,
              created_at: new Date().toISOString()
            });
          }
        } catch (creditErr) {
          console.warn('Admin complete GIGA unit error:', creditErr.message);
        }
      }

      await saveAdminConfig(supabase, config);
      await writeAuditLog(supabase, session.sub, 'update_giga_unit', clientIp, unitId, { status, ownerEmail, matchedBuyers });
      return res.status(200).json({ success: true, message: `Unit ${unitId} successfully updated!` });
    }

    // ─── 11. Staff Management (Superadmin Only) ─────────────────────────────
    if (action === 'get_staff') {
      if (!isSuperAdmin) return res.status(403).json({ error: 'Superadmin only' });
      const staffSanitized = (config.staff || []).map(s => ({
        id: s.id,
        name: s.name,
        username: s.username,
        permissions: s.permissions || [],
        created_at: s.created_at
      }));
      return res.status(200).json({ success: true, staff: staffSanitized });
    }

    if (action === 'create_staff') {
      if (!isSuperAdmin) return res.status(403).json({ error: 'Superadmin only' });
      const { name, username, password, permissions } = req.body || {};

      if (!name || !username || !password) {
        return res.status(400).json({ error: 'Name, username and password required' });
      }
      if (String(password).length < 8) {
        return res.status(400).json({ error: 'Staff password must be at least 8 characters.' });
      }

      const cleanU = String(username).trim();
      if (cleanU.toLowerCase() === (config.admin_username || 'Gigaadmin').toLowerCase()) {
        return res.status(400).json({ error: 'Cannot use superadmin username' });
      }

      config.staff = config.staff || [];
      if (config.staff.some(s => s.username.toLowerCase() === cleanU.toLowerCase())) {
        return res.status(400).json({ error: 'Staff username already exists' });
      }

      const newStaff = {
        id: 'staff_' + Date.now(),
        name: String(name).trim(),
        username: cleanU,
        password_hash: hashPassword(String(password).trim()),
        permissions: Array.isArray(permissions) ? permissions : ['deposits', 'withdrawals'],
        created_at: new Date().toISOString()
      };

      config.staff.push(newStaff);
      await saveAdminConfig(supabase, config);
      await writeAuditLog(supabase, session.sub, 'create_staff', clientIp, cleanU, { permissions: newStaff.permissions });

      return res.status(200).json({
        success: true,
        message: 'Staff member created successfully!',
        staff: {
          id: newStaff.id,
          name: newStaff.name,
          username: newStaff.username,
          permissions: newStaff.permissions,
          created_at: newStaff.created_at
        }
      });
    }

    if (action === 'delete_staff') {
      if (!isSuperAdmin) return res.status(403).json({ error: 'Superadmin only' });
      const { username } = req.body || {};

      config.staff = (config.staff || []).filter(s => s.username.toLowerCase() !== String(username).toLowerCase());
      await saveAdminConfig(supabase, config);
      await writeAuditLog(supabase, session.sub, 'delete_staff', clientIp, username, {});

      return res.status(200).json({ success: true, message: 'Staff member deleted' });
    }

    // ─── 12. Notification Broadcast Center ──────────────────────────────────
    if (action === 'get_notifications') {
      return res.status(200).json({
        success: true,
        notifications: config.notifications || []
      });
    }

    if (action === 'post_notification') {
      if (!hasPerm('notifications')) return res.status(403).json({ error: 'Access denied' });
      const { title, type, message, priority } = req.body || {};

      if (!title || !message) {
        return res.status(400).json({ error: 'Title and message required' });
      }

      const newNotif = {
        id: 'notif_' + Date.now(),
        title: String(title).trim(),
        type: type || 'Network Announcement',
        message: String(message).trim(),
        priority: priority || 'normal',
        author: session.name || session.sub,
        created_at: new Date().toISOString()
      };

      config.notifications = config.notifications || [];
      config.notifications.unshift(newNotif);
      if (config.notifications.length > 20) {
        config.notifications = config.notifications.slice(0, 20);
      }

      await saveAdminConfig(supabase, config);
      await writeAuditLog(supabase, session.sub, 'post_notification', clientIp, newNotif.id, { title: newNotif.title });

      return res.status(200).json({
        success: true,
        message: 'Broadcast published to all users!',
        notification: newNotif
      });
    }

    if (action === 'delete_notification') {
      if (!hasPerm('notifications')) return res.status(403).json({ error: 'Access denied' });
      const { id } = req.body || {};

      config.notifications = (config.notifications || []).filter(n => n.id !== id);
      await saveAdminConfig(supabase, config);
      await writeAuditLog(supabase, session.sub, 'delete_notification', clientIp, id, {});

      return res.status(200).json({ success: true, message: 'Notification removed' });
    }

    return res.status(400).json({ error: 'Unknown action' });

  } catch (err) {
    console.error('Admin API error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
};
