// api/record-referral.js
// Saves a new referral relationship once for the authenticated signed-up user

const {
  applySecurityMiddleware,
  getServiceSupabaseClient,
  requireAuthenticatedUser
} = require('./_security');

module.exports = async (req, res) => {
  const proceed = await applySecurityMiddleware(req, res, {
    endpoint: 'record-referral',
    rateLimit: { max: 5, windowMs: 60 * 1000 }
  });
  if (!proceed) return;

  try {
    const supabase = getServiceSupabaseClient();
    const { referrer_code, referred_email, referred_username } = req.body || {};

    const auth = await requireAuthenticatedUser(req, res, supabase, { expectedEmail: referred_email });
    if (!auth) return;

    const cleanRef = String(referrer_code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    if (!cleanRef || cleanRef.length < 4) {
      return res.status(400).json({ error: 'Valid referrer_code is required' });
    }

    const profile = auth.profile;
    const cleanEmail = auth.authEmail;
    const cleanUsername = (profile.username || referred_username || 'Member').toString().trim().slice(0, 50);

    // Prevent self-referral
    if (profile.referral_code && profile.referral_code.toUpperCase() === cleanRef) {
      return res.status(400).json({ error: 'Cannot use your own referral code' });
    }

    // Do not overwrite an already-attributed referral
    if (profile.referred_by) {
      return res.status(200).json({
        success: true,
        already_recorded: true,
        referrer_code: profile.referred_by
      });
    }

    // Verify referrer_code actually belongs to an existing user
    const { data: referrerProf } = await supabase
      .from('profiles')
      .select('id, referral_code')
      .eq('referral_code', cleanRef)
      .maybeSingle();

    if (!referrerProf) {
      return res.status(404).json({ error: 'Referral code not found' });
    }

    await supabase
      .from('profiles')
      .update({ referred_by: cleanRef })
      .eq('id', profile.id)
      .is('referred_by', null);

    try {
      await supabase
        .from('referrals')
        .upsert({
          referrer_code: cleanRef,
          referred_email: cleanEmail,
          referred_username: cleanUsername,
          created_at: new Date().toISOString()
        }, { onConflict: 'referred_email' });
    } catch (refErr) { }

    return res.status(200).json({
      success: true,
      message: 'Referral recorded successfully',
      referrer_code: cleanRef,
      referred_email: cleanEmail,
      referred_username: cleanUsername
    });

  } catch (err) {
    console.error('record-referral error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
};
