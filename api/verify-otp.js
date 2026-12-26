const crypto = require('crypto');
const {
  applySecurityMiddleware,
  isValidEmail,
  isDisposableOrTestEmail,
  getServerOtpSecret,
  getServiceSupabaseClient,
  getAnonSupabaseClient
} = require('./_security');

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
  // Strict rate limit: 6 verify attempts per minute per IP
  const proceed = await applySecurityMiddleware(req, res, {
    endpoint: 'verify-otp',
    rateLimit: { max: 6, windowMs: 60 * 1000 },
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
    const purpose = newPassword !== null ? 'reset' : (body?.type === 'reset' ? 'reset' : 'signup');

    if (!email || !isValidEmail(email) || !otp || !token) {
      return res.status(400).json({
        success: false,
        message: 'Missing or invalid email, OTP code, or verification token.'
      });
    }

    if (isDisposableOrTestEmail(email)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid email domain.'
      });
    }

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

    const otpSecret = getServerOtpSecret();
    const computedHash = crypto
      .createHmac('sha256', otpSecret)
      .update(`${email}:${purpose}:${otp}:${expiresAt}`)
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

    // ─── Forgot-Password Update (Strictly gated by verified HMAC OTP + 'reset' purpose) ───
    if (newPassword !== null) {
      if (newPassword.length < 6 || newPassword.length > 128) {
        return res.status(400).json({
          success: false,
          message: 'New password must be between 6 and 128 characters.'
        });
      }

      const supabase = getServiceSupabaseClient();

      let authUser = await findAuthUserByEmail(supabase, email);
      const { data: prof } = await supabase
        .from('profiles')
        .select('id, email, username, full_name, referral_code, deposit_addresses')
        .ilike('email', email)
        .maybeSingle();

      if (prof?.deposit_addresses?.sync_state?.account_status === 'suspended') {
        return res.status(403).json({
          success: false,
          message: 'Account suspended. Contact support@chainviora.com.'
        });
      }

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

      // Sign in immediately on server so frontend receives a real Supabase JWT session
      let session = null;
      try {
        const authClient = getAnonSupabaseClient();
        const { data: signInData } = await authClient.auth.signInWithPassword({
          email: email,
          password: newPassword
        });
        if (signInData && signInData.session) {
          session = signInData.session;
        }
      } catch (sErr) { }

      const meta = (authUser && authUser.user_metadata) || {};
      return res.status(200).json({
        success: true,
        verified: true,
        password_updated: true,
        userId: (authUser && authUser.id) || (prof && prof.id) || null,
        username: (prof && prof.username) || meta.username || null,
        full_name: (prof && prof.full_name) || meta.full_name || null,
        referral_code: (prof && prof.referral_code) || meta.referral_code || null,
        session,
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
