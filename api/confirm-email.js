// api/confirm-email.js
// Handles:
// 1. Server-side email confirmation & metadata/profile sync (with full pagination across auth.users)
// 2. Server-side resilient login proxy (action: 'login') so Jio / ISP blocks or unconfirmed emails never fail login

const { isRateLimited, getClientIp, setSecurityHeaders } = require('./_security');

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://bhcddgzlzyzovecccmrj.supabase.co';
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY || 'sb_publishable_HwMEDaihTWj54hP1s90VDA_ndMsJnJY';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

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
    const { action, email, password, username, referral_code } = body || {};
    const cleanEmail = email ? email.trim().toLowerCase() : '';
    if (!cleanEmail) return res.status(400).json({ error: 'email is required' });

    const { createClient } = require('@supabase/supabase-js');

    // ─── SERVER-SIDE LOGIN PROXY (Resilient against ISP/CDN blocks & unconfirmed emails) ───
    if (action === 'login') {
      const clientIp = getClientIp(req);
      if (isRateLimited(clientIp, 'auth-login', 20, 60 * 1000)) {
        res.setHeader('Retry-After', '60');
        return res.status(429).json({
          success: false,
          error: 'Too many login attempts. Please wait a minute and try again.'
        });
      }

      if (!password || typeof password !== 'string') {
        return res.status(400).json({ success: false, error: 'Email and password are required.' });
      }

      const authClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
        auth: { autoRefreshToken: false, persistSession: false }
      });

      let { data: loginData, error: loginErr } = await authClient.auth.signInWithPassword({
        email: cleanEmail,
        password: password
      });

      // If blocked strictly due to unconfirmed email and service key exists, auto-confirm & retry once
      if (loginErr && /email not confirmed|email_not_confirmed/i.test(loginErr.message || '') && SUPABASE_SERVICE_KEY) {
        const adminClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
          auth: { autoRefreshToken: false, persistSession: false }
        });
        try {
          const authUser = await findAuthUserByEmail(adminClient, cleanEmail);
          if (authUser) {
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

      // Fetch profile using service key (or anon key) so username & referral_code are always present
      let profile = null;
      try {
        const dbClient = SUPABASE_SERVICE_KEY
          ? createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, { auth: { autoRefreshToken: false, persistSession: false } })
          : authClient;
        const { data: profData } = await dbClient
          .from('profiles')
          .select('id, email, username, full_name, referral_code')
          .eq('id', loginData.user.id)
          .maybeSingle();
        profile = profData || null;
      } catch (pErr) { }

      return res.status(200).json({
        success: true,
        user: loginData.user,
        session: loginData.session || null,
        profile
      });
    }

    // ─── EMAIL AUTO-CONFIRM & METADATA SYNC ───
    if (!SUPABASE_SERVICE_KEY) {
      return res.status(200).json({
        success: true,
        note: 'Service key not set, skipping confirm',
        username: username || null
      });
    }

    const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
      auth: { autoRefreshToken: false, persistSession: false }
    });

    const targetUser = await findAuthUserByEmail(supabase, cleanEmail);
    if (!targetUser) {
      return res.status(404).json({ error: 'User not found', note: 'May not be registered yet' });
    }

    const existingMeta = targetUser.user_metadata || {};
    const finalUsername = existingMeta.username || username || null;
    const finalRefCode = existingMeta.referral_code || referral_code || null;

    const updatePayload = {
      email_confirm: true,
      user_metadata: {
        ...existingMeta,
        ...(finalUsername ? { username: finalUsername } : {}),
        ...(finalRefCode ? { referral_code: finalRefCode } : {})
      }
    };

    const { error: updateErr } = await supabase.auth.admin.updateUserById(
      targetUser.id,
      updatePayload
    );

    if (updateErr) {
      console.error('Email confirm error:', updateErr.message);
      return res.status(500).json({ error: updateErr.message });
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
      } catch (profErr) {
        console.warn('Profile upsert note in confirm-email:', profErr.message);
      }
    }

    console.log('Email confirmed & metadata locked for:', cleanEmail, 'userId:', targetUser.id, 'username:', finalUsername);
    return res.status(200).json({
      success: true,
      message: 'Email confirmed successfully',
      userId: targetUser.id,
      username: finalUsername,
      referral_code: finalRefCode
    });

  } catch (err) {
    console.error('confirm-email fatal:', err.message);
    return res.status(500).json({ error: 'Internal server error', message: err.message });
  }
};
