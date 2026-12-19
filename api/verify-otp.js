const crypto = require('crypto');
const { applySecurityMiddleware, isValidEmail } = require('./_security');

const OTP_SECRET = process.env.OTP_SECRET || 'chainviora-secret-key-otp-2026';
const SUPABASE_URL = process.env.SUPABASE_URL || 'https://bhcddgzlzyzovecccmrj.supabase.co';
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || '';

async function findAuthUserByEmail(supabase, cleanEmail) {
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
  // 🔒 Rate limit: 10 verify attempts per minute per IP; skipBodySanitize preserves exact password chars
  const proceed = await applySecurityMiddleware(req, res, {
    endpoint: 'verify-otp',
    rateLimit: { max: 10, windowMs: 60 * 1000 },
    skipBodySanitize: true
  });
  if (!proceed) return;

  try {
    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (e) { body = {}; }
    }

    const email = body?.email ? body.email.trim().toLowerCase() : '';
    const otp = body?.otp ? body.otp.toString().trim() : '';
    const token = body?.token ? body.token.trim() : '';
    const newPassword = (typeof body?.new_password === 'string') ? body.new_password : null;

    if (!email || !isValidEmail(email) || !otp || !token) {
      return res.status(400).json({
        success: false,
        message: 'Missing or invalid email, OTP code, or verification token.'
      });
    }

    // OTP must be exactly 6 digits
    if (!/^\d{6}$/.test(otp)) {
      return res.status(400).json({ success: false, message: 'OTP must be exactly 6 digits.' });
    }

    const parts = token.split('.');
    if (parts.length !== 2) {
      return res.status(400).json({ success: false, message: 'Invalid token format.' });
    }

    const [expectedHash, expiresAtStr] = parts;
    const expiresAt = parseInt(expiresAtStr, 10);

    if (isNaN(expiresAt) || Date.now() > expiresAt) {
      return res.status(400).json({
        success: false,
        message: 'Verification code has expired. Please click Get OTP again.'
      });
    }

    // Recompute HMAC to verify authenticity (constant-time comparison prevents timing attacks)
    const computedHash = crypto
      .createHmac('sha256', OTP_SECRET)
      .update(`${email}:${otp}:${expiresAt}`)
      .digest('hex');

    const isValid = /^[a-f0-9]{64}$/i.test(expectedHash) &&
      crypto.timingSafeEqual(
        Buffer.from(computedHash, 'hex'),
        Buffer.from(expectedHash, 'hex')
      );

    if (!isValid) {
      return res.status(400).json({
        success: false,
        message: 'Incorrect 6-digit OTP code. Please enter the valid code from your email.'
      });
    }

    // ─── Optional Forgot-Password Update (Strictly gated by verified HMAC OTP above) ───
    if (newPassword !== null) {
      if (newPassword.length < 6) {
        return res.status(400).json({
          success: false,
          message: 'New password must be at least 6 characters long.'
        });
      }

      if (!SUPABASE_SERVICE_KEY) {
        return res.status(500).json({
          success: false,
          message: 'Server auth key not configured for password reset.'
        });
      }

      const { createClient } = require('@supabase/supabase-js');
      const supabase = createClient(SUPABASE_URL, SUPABASE_SERVICE_KEY, {
        auth: { autoRefreshToken: false, persistSession: false }
      });

      let authUser = await findAuthUserByEmail(supabase, email);
      const { data: prof } = await supabase
        .from('profiles')
        .select('id, email, username, full_name, referral_code')
        .ilike('email', email)
        .maybeSingle();

      if (authUser) {
        const { error: updErr } = await supabase.auth.admin.updateUserById(authUser.id, {
          password: newPassword,
          email_confirm: true
        });
        if (updErr) {
          return res.status(500).json({
            success: false,
            message: 'Could not update password in authentication system: ' + updErr.message
          });
        }
      } else if (prof) {
        // Recover missing auth.users record using exact profiles.id so balances/orders remain synced
        const { data: created, error: createErr } = await supabase.auth.admin.createUser({
          id: prof.id,
          email: email,
          password: newPassword,
          email_confirm: true,
          user_metadata: {
            full_name: prof.full_name || 'Chainviora Member',
            username: prof.username || undefined,
            referral_code: prof.referral_code || undefined
          }
        });
        if (createErr) {
          return res.status(500).json({
            success: false,
            message: 'Could not restore account credentials: ' + createErr.message
          });
        }
        authUser = created.user;
      } else {
        return res.status(404).json({
          success: false,
          message: 'No account found with this email address. Please Sign Up first.'
        });
      }

      const meta = (authUser && authUser.user_metadata) || {};
      return res.status(200).json({
        success: true,
        verified: true,
        password_updated: true,
        userId: (authUser && authUser.id) || (prof && prof.id) || null,
        username: (prof && prof.username) || meta.username || null,
        full_name: (prof && prof.full_name) || meta.full_name || null,
        referral_code: (prof && prof.referral_code) || meta.referral_code || null,
        message: 'Password updated successfully!'
      });
    }

    return res.status(200).json({
      success: true,
      verified: true,
      message: 'Email address verified successfully!'
    });
  } catch (err) {
    console.error('verify-otp handler error:', err);
    return res.status(500).json({ success: false, message: 'Internal server error.' });
  }
};
