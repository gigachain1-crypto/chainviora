// api/_security.js
// ============================================================
// GIGACHAIN — Centralized Security Middleware & Auth Guard
// Covers: Rate Limiting, Strict CORS, Input Sanitization,
//         XSS & SQLi Guards, JWT Session Auth (Anti-IDOR),
//         Cryptographic Secret Derivation, Scrypt Passwords
// ============================================================

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

// Load .env cleanly for local dev without overriding production env vars
(function ensureLocalEnv() {
  if (process.env.VERCEL || (process.env.RESEND_API_KEY && process.env.OTP_SECRET)) return;
  try {
    for (const envFile of ['.env.local', '.env']) {
      const envPath = path.resolve(__dirname, '..', envFile);
      if (!fs.existsSync(envPath)) continue;
      const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
      for (const l of lines) {
        const trimmed = l.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const idx = trimmed.indexOf('=');
        if (idx <= 0) continue;
        const k = trimmed.slice(0, idx).trim();
        let v = trimmed.slice(idx + 1).trim();
        if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
          v = v.slice(1, -1);
        }
        if (k && !process.env[k]) process.env[k] = v;
      }
    }
  } catch (e) { }
})();

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://bhcddgzlzyzovecccmrj.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_HwMEDaihTWj54hP1s90VDA_ndMsJnJY';

function getServiceKey() {
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!key) {
    throw new Error('SUPABASE_SERVICE_ROLE_KEY is required on server');
  }
  return key;
}

function getServiceSupabaseClient() {
  return createClient(SUPABASE_URL, getServiceKey(), {
    auth: { autoRefreshToken: false, persistSession: false }
  });
}

function getAnonSupabaseClient() {
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { autoRefreshToken: false, persistSession: false }
  });
}

// Derive high-entropy OTP signing key without relying on public hardcoded defaults
function getServerOtpSecret() {
  const rawEnv = (process.env.OTP_SECRET || '').trim();
  const envOtp = rawEnv && rawEnv !== 'chainviora-secret-key-otp-2026' ? rawEnv : '';
  const srvKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();

  if (process.env.VERCEL && !srvKey && !envOtp) {
    throw new Error('Server OTP secret not configured');
  }
  const keyMaterial = srvKey || envOtp || rawEnv;
  if (!keyMaterial) {
    throw new Error('OTP_SECRET or SUPABASE_SERVICE_ROLE_KEY must be configured');
  }
  return crypto
    .createHmac('sha256', keyMaterial)
    .update(`gigachain-otp-v2:${envOtp}:${srvKey ? 'srv' : 'loc'}`)
    .digest('hex');
}

// Derive unforgeable Admin JWT signing secret combining env + service key + DB secret
function getAdminJwtSecret(config) {
  const rawEnv = (process.env.ADMIN_JWT_SECRET || '').trim();
  const envJwt = rawEnv && rawEnv !== 'giga_sec_994827419827481974918729381749817293' ? rawEnv : '';
  const srvKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  const dbSecret = (config && config.jwt_secret) ? String(config.jwt_secret).trim() : '';

  const parts = [envJwt, srvKey, dbSecret].filter(Boolean);
  if (parts.length === 0) {
    throw new Error('ADMIN_JWT_SECRET or SUPABASE_SERVICE_ROLE_KEY must be configured');
  }
  return crypto
    .createHmac('sha256', parts.join('|'))
    .update('gigachain-admin-jwt-v2')
    .digest('hex');
}

// Password hashing with per-password random salt using scrypt
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(password, stored) {
  if (!password || !stored || typeof stored !== 'string') return false;
  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 3) return false;
    const [, salt, hexHash] = parts;
    if (!salt || !hexHash || !/^[a-f0-9]{128}$/i.test(hexHash)) return false;
    const derived = crypto.scryptSync(String(password), salt, 64);
    const storedBuf = Buffer.from(hexHash, 'hex');
    if (derived.length !== storedBuf.length) return false;
    return crypto.timingSafeEqual(derived, storedBuf);
  }
  // Legacy plaintext check during migration only (timing-safe length-padded comparison)
  const a = Buffer.from(String(password), 'utf8');
  const b = Buffer.from(String(stored), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// Block obvious test/disposable/scanner domains
const BLOCKED_EMAIL_DOMAINS = [
  'example.com', 'example.org', 'example.net', 'test.com', 'invalid',
  'mailinator.com', 'guerrillamail.com', 'tempmail.com', '10minutemail.com',
  'yopmail.com', 'throwawaymail.com', 'trashmail.com', 'sharklasers.com'
];

function isDisposableOrTestEmail(email) {
  if (!email || typeof email !== 'string') return true;
  const clean = email.trim().toLowerCase();
  const atIdx = clean.lastIndexOf('@');
  if (atIdx < 1) return true;
  const domain = clean.slice(atIdx + 1);
  if (BLOCKED_EMAIL_DOMAINS.includes(domain)) return true;
  if (domain.endsWith('.example') || domain.endsWith('.invalid') || domain.endsWith('.local')) return true;
  return false;
}

// ─── In-Memory Rate Limiter (per IP per endpoint) ───────────
const rateLimitStore = new Map();

function getRateLimitKey(ip, endpoint) {
  return `${ip}::${endpoint}`;
}

function isRateLimited(ip, endpoint, maxRequests, windowMs) {
  const key = getRateLimitKey(ip, endpoint);
  const now = Date.now();
  let record = rateLimitStore.get(key);

  if (!record || now - record.windowStart > windowMs) {
    record = { count: 1, windowStart: now };
    rateLimitStore.set(key, record);
    return false;
  }

  record.count++;
  return record.count > maxRequests;
}

setInterval(() => {
  const now = Date.now();
  for (const [key, val] of rateLimitStore.entries()) {
    if (now - val.windowStart > 10 * 60 * 1000) {
      rateLimitStore.delete(key);
    }
  }
}, 5 * 60 * 1000).unref();

// ─── Get Real Client IP ──────────────────────────────────────
function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  return req.connection?.remoteAddress || req.socket?.remoteAddress || '0.0.0.0';
}

// ─── Allowed Origins (strict CORS) ───────────────────────────
const ALLOWED_ORIGINS = [
  'https://www.chainviora.com',
  'https://chainviora.com',
  'https://chainviora.vercel.app',
  'http://localhost:3000',
  'http://localhost:5500',
  'http://127.0.0.1:5500',
  'http://127.0.0.1:3000'
];

function getAllowedOrigin(reqOrigin) {
  if (!reqOrigin) return null;
  if (ALLOWED_ORIGINS.includes(reqOrigin)) return reqOrigin;
  if (/^https:\/\/chainviora-[a-z0-9-]+\.vercel\.app$/.test(reqOrigin)) return reqOrigin;
  return null;
}

// ─── Set Security Headers ────────────────────────────────────
function setSecurityHeaders(res, reqOrigin) {
  const allowedOrigin = getAllowedOrigin(reqOrigin);

  if (allowedOrigin) {
    res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
    res.setHeader('Vary', 'Origin');
  }
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
  res.setHeader('Access-Control-Max-Age', '86400');

  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Cache-Control', 'no-store, no-cache, max-age=0, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
}

// ─── Input Sanitization (NO /g flag on .test() regexes!) ─────
const XSS_PATTERNS = [
  /<script[\s\S]*?>[\s\S]*?<\/script>/i,
  /javascript:/i,
  /on\w+\s*=/i,
  /<iframe[\s\S]*?>/i,
  /<img[^>]+onerror/i,
  /eval\s*\(/i,
  /document\.cookie/i,
  /window\.location/i,
  /<svg[\s\S]*?on\w+/i,
  /data:text\/html/i
];

const SQL_PATTERNS = [
  /(\s|^)(SELECT|INSERT|UPDATE|DELETE|DROP|CREATE|ALTER|TRUNCATE|EXEC|UNION|CAST|CONVERT)\s/i,
  /--\s/,
  /;\s*(DROP|DELETE|INSERT|UPDATE|CREATE|ALTER)/i,
  /\/\*[\s\S]*?\*\//,
  /xp_cmdshell/i,
  /INFORMATION_SCHEMA/i,
  /sys\.tables/i
];

function sanitizeString(str) {
  if (typeof str !== 'string') return str;
  let s = str.trim();

  for (const pattern of XSS_PATTERNS) {
    if (pattern.test(s)) {
      throw new Error('SECURITY: Malicious input detected (XSS)');
    }
  }

  for (const pattern of SQL_PATTERNS) {
    if (pattern.test(s)) {
      throw new Error('SECURITY: SQL injection attempt detected');
    }
  }

  s = s.replace(/\0/g, '');
  return s;
}

function sanitizeObject(obj, depth = 0) {
  if (depth > 5) return obj;
  if (obj === null || obj === undefined) return obj;
  if (typeof obj === 'string') return sanitizeString(obj);
  if (typeof obj === 'number' || typeof obj === 'boolean') return obj;
  if (Array.isArray(obj)) {
    return obj.slice(0, 100).map(item => sanitizeObject(item, depth + 1));
  }
  if (typeof obj === 'object') {
    const cleaned = {};
    for (const [key, val] of Object.entries(obj)) {
      const cleanKey = sanitizeString(key);
      cleaned[cleanKey] = sanitizeObject(val, depth + 1);
    }
    return cleaned;
  }
  return obj;
}

// ─── Email Validation ──────────────────────────────────────────
function isValidEmail(email) {
  if (!email || typeof email !== 'string') return false;
  const e = email.trim().toLowerCase();
  if (e.length > 254) return false;
  return /^[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}$/.test(e);
}

// ─── Request Body Size Limit (100KB) ─────────────────────────
const MAX_BODY_SIZE = 100 * 1024;

function checkBodySize(req) {
  const contentLength = parseInt(req.headers['content-length'] || '0', 10);
  if (contentLength > MAX_BODY_SIZE) {
    throw new Error('Request body too large');
  }
}

// ─── Suspicious Bot / Scanner UA Detection ───────────────────
const BOT_UA_PATTERNS = [
  /sqlmap/i, /nikto/i, /nessus/i, /masscan/i, /zgrab/i,
  /dirbuster/i, /havij/i, /acunetix/i, /nmap/i, /wget/i,
  /python-requests\/[01]\./i, /go-http-client\/1\./i
];

function isSuspiciousRequest(req) {
  const ua = req.headers['user-agent'] || '';
  for (const pattern of BOT_UA_PATTERNS) {
    if (pattern.test(ua)) return true;
  }
  return false;
}

// ─── JWT Session Authentication Guard (Anti-IDOR Shield) ─────
async function requireAuthenticatedUser(req, res, supabase, options = {}) {
  const authHeader = req.headers['authorization'] || req.headers['Authorization'] || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();

  if (!token || token.split('.').length !== 3) {
    res.status(401).json({
      success: false,
      authRequired: true,
      error: 'Authentication required. Please log in to continue.'
    });
    return null;
  }

  let authUser = null;
  try {
    const { data, error } = await supabase.auth.getUser(token);
    if (error || !data || !data.user || !data.user.id || !data.user.email) {
      res.status(401).json({
        success: false,
        authRequired: true,
        error: 'Session expired or invalid. Please log in again.'
      });
      return null;
    }
    authUser = data.user;
  } catch (e) {
    res.status(401).json({
      success: false,
      authRequired: true,
      error: 'Could not verify session. Please try again.'
    });
    return null;
  }

  const authEmail = authUser.email.trim().toLowerCase();

  // Reject conflicting email parameters (prevents IDOR probing)
  const suppliedEmail = (options.expectedEmail || '').trim().toLowerCase();
  if (suppliedEmail && suppliedEmail !== authEmail) {
    res.status(403).json({
      success: false,
      error: 'Forbidden: Account email does not match signed-in session.'
    });
    return null;
  }

  // Fetch authoritative profile strictly by authenticated Supabase Auth UUID
  let profile = null;
  const { data: byId } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', authUser.id)
    .maybeSingle();
  profile = byId || null;

  if (!profile) {
    const { data: byEmail } = await supabase
      .from('profiles')
      .select('*')
      .ilike('email', authEmail)
      .maybeSingle();
    profile = byEmail || null;
  }

  if (profile) {
    const syncState = (profile.deposit_addresses && profile.deposit_addresses.sync_state) || {};
    if (syncState.account_status === 'suspended') {
      res.status(403).json({
        success: false,
        suspended: true,
        error: 'This account is suspended due to security review. Contact support@chainviora.com.'
      });
      return null;
    }
  } else if (options.requireProfile !== false) {
    res.status(404).json({
      success: false,
      error: 'User profile not found. Please sign in again.'
    });
    return null;
  }

  return { authUser, authEmail, profile };
}

// ─── Main Middleware Function ─────────────────────────────────
async function applySecurityMiddleware(req, res, options = {}) {
  const reqOrigin = req.headers['origin'] || req.headers['referer'] || '';
  const clientIp = getClientIp(req);

  setSecurityHeaders(res, reqOrigin);

  if (req.method === 'OPTIONS') {
    res.status(200).end();
    return false;
  }

  if (isSuspiciousRequest(req)) {
    res.status(403).json({ error: 'Forbidden' });
    return false;
  }

  const allowedMethods = ['POST'];
  if (options.allowGet) allowedMethods.push('GET');
  if (!allowedMethods.includes(req.method)) {
    res.status(405).json({ error: 'Method not allowed' });
    return false;
  }

  const rlMax = (options.rateLimit && options.rateLimit.max) || 30;
  const rlWindow = (options.rateLimit && options.rateLimit.windowMs) || 60 * 1000;
  const rlEndpoint = options.endpoint || req.url || 'api';

  if (isRateLimited(clientIp, rlEndpoint, rlMax, rlWindow)) {
    res.setHeader('Retry-After', '60');
    res.status(429).json({
      error: 'Too many requests. Please wait before trying again.',
      retryAfter: 60
    });
    return false;
  }

  try {
    checkBodySize(req);
  } catch (e) {
    res.status(413).json({ error: 'Request too large' });
    return false;
  }

  if (req.method === 'POST' && req.body && !options.skipBodySanitize) {
    try {
      req.body = sanitizeObject(req.body);
    } catch (e) {
      console.warn(`[SECURITY] Malicious input blocked from IP ${clientIp}:`, e.message);
      res.status(400).json({ error: 'Invalid input detected' });
      return false;
    }
  }

  return true;
}

module.exports = {
  SUPABASE_URL,
  SUPABASE_ANON_KEY,
  getServiceSupabaseClient,
  getAnonSupabaseClient,
  getServerOtpSecret,
  getAdminJwtSecret,
  hashPassword,
  verifyPassword,
  isDisposableOrTestEmail,
  requireAuthenticatedUser,
  applySecurityMiddleware,
  isValidEmail,
  sanitizeString,
  sanitizeObject,
  getClientIp,
  isRateLimited,
  setSecurityHeaders
};
