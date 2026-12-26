// api/confirm-email.js
// Handles:
// 1. Server-side resilient login proxy (action: 'login')
// 2. Server-side session token refresh proxy (action: 'refresh')
// 3. Verified email confirmation & initial metadata sync on signup

const crypto = require('crypto');
const {
  isRateLimited,
  getClientIp,
  setSecurityHeaders,
  getAnonSupabaseClient,
  getServiceSupabaseClient,
  getServerOtpSecret,
  isValidEmail,
  isDisposableOrTestEmail
} = require('./_security');

async function findAuthUserByEmail(supabase, email) {
  const cleanEmail = email.trim().toLowerCase();
  let page = 1;
  while (true) {
    const { data, error } = await supabase.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw new Error(error.message);
    const users = (data && Array.isArray(data.users)) ? data.users : [];
    const found = users.find(u => u.email && u.email.trim().toLowerCase() === cleanEmail);
    if (found) return found;
    if (users.length < 1000) break;
    page++;
  }
  return null;
}

module.exports = async (req, res) => {
  const reqOrigin = req.headers['origin'] || req.headers['referer'] || '';
  setSecurityHeaders(res, reqOrigin);
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  try {
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (e) { body = {}; }
    }
    const { action, email, password, refresh_token, username, referral_code, otp, otp_token } = body || {};
    const clientIp = getClientIp(req);

    // ─── SERVER-SIDE SESSION REFRESH PROXY ────────────────────────────────────
    if (action === 'refresh') {
      if (isRateLimited(clientIp, 'auth-refresh', 30, 60 * 1000)) {
        return res.status(429).json({ success: false, error: 'Too many refresh requests.' });
      }
      if (!refresh_token || typeof refresh_token !== 'string') {
        return res.status(400).json({ success: false, error: 'refresh_token is required.' });
      }
      const authClient = getAnonSupabaseClient();
      const { data, error } = await authClient.auth.refreshSession({ refresh_token });
      if (error || !data || !data.session) {
        return res.status(401).json({ success: false, error: (error && error.message) || 'Session expired' });
      }
      return res.status(200).json({
        success: true,
        user: data.user,
        session: data.session
      });
    }

    const cleanEmail = email ? email.trim().toLowerCase() : '';
    if (!cleanEmail || !isValidEmail(cleanEmail)) {
      return res.status(400).json({ error: 'Valid email is required' });
    }

    // ─── SERVER-SIDE LOGIN PROXY (Resilient against ISP/CDN blocks) ──────────
    if (action === 'login') {
      if (isRateLimited(clientIp, 'auth-login', 15, 60 * 1000)) {
        res.setHeader('Retry-After', '60');
        return res.status(429).json({
          success: false,
          error: 'Too many login attempts. Please wait a minute and try again.'
        });
      }

      if (!password || typeof password !== 'string') {
        return res.status(400).json({ success: false, error: 'Email and password are required.' });
      }

      const authClient = getAnonSupabaseClient();
      let { data: loginData, error: loginErr } = await authClient.auth.signInWithPassword({
        email: cleanEmail,
        password: password
      });

      const hasServiceKey = Boolean((process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim());

      if (loginErr && /email not confirmed|email_not_confirmed/i.test(loginErr.message || '') && hasServiceKey) {
        const adminClient = getServiceSupabaseClient();
        try {
          const authUser = await findAuthUserByEmail(adminClient, cleanEmail);
          if (authUser && !authUser.email_confirmed_at) {
            await adminClient.auth.admin.updateUserById(authUser.id, { email_confirm: true });
            const retryRes = await authClient.auth.signInWithPassword({
              email: cleanEmail,
              password: password
            });
            loginData = retryRes.data;
            loginErr = retryRes.error;
          }
        } catch (confirmErr) {
          console.warn('Auto-confirm during login notice:', confirmErr.message);
        }
      }

      if (loginErr || !loginData || !loginData.user) {
        const msg = (loginErr && loginErr.message) || 'Invalid login credentials';
        const isCredErr = /invalid login|invalid_credentials|user not found/i.test(msg);
        return res.status(isCredErr ? 401 : 400).json({
          success: false,
          error: isCredErr ? 'Invalid login credentials' : msg
        });
      }

      let profile = null;
      try {
        const dbClient = hasServiceKey ? getServiceSupabaseClient() : authClient;
        const { data: profData } = await dbClient
          .from('profiles')
          .select('id, email, username, full_name, referral_code, deposit_addresses')
          .eq('id', loginData.user.id)
          .maybeSingle();

        if (profData?.deposit_addresses?.sync_state?.account_status === 'suspended') {
          return res.status(403).json({
            success: false,
            error: 'Account suspended due to security review. Contact support@chainviora.com.'
          });
        }

        if (profData) {
          profile = {
            id: profData.id,
            email: profData.email,
            username: profData.username,
            full_name: profData.full_name,
            referral_code: profData.referral_code
          };
        }
      } catch (pErr) { }

      return res.status(200).json({
        success: true,
        user: loginData.user,
        session: loginData.session || null,
        profile
      });
    }

    // ─── EMAIL AUTO-CONFIRM ON SIGNUP ─────────────────────────────────────────
    if (isRateLimited(clientIp, 'auth-confirm', 10, 60 * 1000)) {
      return res.status(429).json({ error: 'Too many confirmation requests.' });
    }

    if (isDisposableOrTestEmail(cleanEmail)) {
      return res.status(400).json({ error: 'Invalid email domain.' });
    }

    if (!(process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim()) {
      return res.status(503).json({ error: 'Server auth key not configured' });
    }

    const supabase = getServiceSupabaseClient();
    const targetUser = await findAuthUserByEmail(supabase, cleanEmail);
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Require either valid signup OTP proof OR an unconfirmed user created within the last 15 minutes
    let otpVerified = false;
    if (otp && otp_token && typeof otp_token === 'string' && otp_token.includes('.')) {
      try {
        const [expHash, expStr] = otp_token.split('.');
        const expMs = parseInt(expStr, 10);
        if (!isNaN(expMs) && Date.now() <= expMs && /^[a-f0-9]{64}$/i.test(expHash)) {
          const computed = crypto
            .createHmac('sha256', getServerOtpSecret())
            .update(`${cleanEmail}:signup:${String(otp).trim()}:${expMs}`)
            .digest('hex');
          otpVerified = crypto.timingSafeEqual(Buffer.from(computed, 'hex'), Buffer.from(expHash, 'hex'));
        }
      } catch (e) { }
    }

    const isFreshUnconfirmed = !targetUser.email_confirmed_at &&
      targetUser.created_at &&
      (Date.now() - Date.parse(targetUser.created_at) < 15 * 60 * 1000);

    if (!otpVerified && !isFreshUnconfirmed) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Email confirmation requires active signup verification.'
      });
    }

    const existingMeta = targetUser.user_metadata || {};
    const finalUsername = existingMeta.username || username || null;
    const finalRefCode = existingMeta.referral_code || referral_code || null;

    if (!targetUser.email_confirmed_at || (!existingMeta.username && finalUsername)) {
      const { error: updateErr } = await supabase.auth.admin.updateUserById(targetUser.id, {
        email_confirm: true,
        user_metadata: {
          ...existingMeta,
          ...(finalUsername ? { username: finalUsername } : {}),
          ...(finalRefCode ? { referral_code: finalRefCode } : {})
        }
      });
      if (updateErr) {
        return res.status(500).json({ error: updateErr.message });
      }
    }

    if (finalUsername) {
      try {
        await supabase
          .from('profiles')
          .upsert({
            id: targetUser.id,
            email: targetUser.email,
            username: finalUsername,
            ...(finalRefCode ? { referral_code: finalRefCode } : {})
          }, { onConflict: 'id' });
      } catch (profErr) { }
    }

    return res.status(200).json({
      success: true,
      message: 'Email confirmed successfully',
      userId: targetUser.id,
      username: finalUsername,
      referral_code: finalRefCode
    });

  } catch (err) {
    console.error('confirm-email fatal:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
};
