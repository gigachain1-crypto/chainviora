// api/get-referrals.js
// Fetches authenticated user's referred friends list & bonus qualification status

const {
  applySecurityMiddleware,
  getServiceSupabaseClient,
  requireAuthenticatedUser
} = require('./_security');

module.exports = async (req, res) => {
  const proceed = await applySecurityMiddleware(req, res, {
    endpoint: 'get-referrals',
    allowGet: true,
    rateLimit: { max: 20, windowMs: 60 * 1000 }
  });
  if (!proceed) return;

  try {
    const supabase = getServiceSupabaseClient();
    const auth = await requireAuthenticatedUser(req, res, supabase);
    if (!auth) return;

    const profile = auth.profile;
    const ownRefCode = profile.referral_code ? profile.referral_code.trim().toUpperCase().slice(0, 6) : '';
    const requestedCode = (req.query?.ref_code || req.body?.ref_code || ownRefCode).toString().trim().toUpperCase().slice(0, 6);

    if (!ownRefCode) {
      return res.status(200).json({
        success: true,
        referrer_code: '',
        referrals: [],
        total_invited: 0,
        total_earned: 0
      });
    }

    if (requestedCode && requestedCode !== ownRefCode) {
      return res.status(403).json({ error: 'Forbidden: Cannot view another user referral list.' });
    }

    const cleanRef = ownRefCode;

    let refList = [];
    try {
      const { data: rows } = await supabase
        .from('referrals')
        .select('*')
        .eq('referrer_code', cleanRef)
        .order('created_at', { ascending: false });
      if (rows) refList = rows;
    } catch (e) { }

    try {
      const { data: profiles } = await supabase
        .from('profiles')
        .select('username, email, usdt_balance, created_at')
        .eq('referred_by', cleanRef);

      if (profiles && profiles.length > 0) {
        profiles.forEach(p => {
          const userBal = parseFloat(p.usdt_balance || 0);
          const isQual = userBal >= 30;
          const exists = refList.find(r => r.referred_email?.toLowerCase() === p.email?.toLowerCase());
          if (exists) {
            exists.deposit_amount = Math.max(parseFloat(exists.deposit_amount || 0), userBal);
            if (isQual) {
              exists.bonus_awarded = true;
              exists.bonus_amount = 5.00;
            }
          } else {
            refList.push({
              referrer_code: cleanRef,
              referred_email: p.email,
              referred_username: p.username,
              deposit_amount: userBal,
              bonus_awarded: isQual,
              bonus_amount: isQual ? 5.00 : 0.00,
              created_at: p.created_at
            });
          }
        });
      }
    } catch (e) { }

    let totalEarned = 0;
    const formatted = refList.map(item => {
      const deposited = parseFloat(item.deposit_amount || 0) >= 30 || item.bonus_awarded === true;
      if (deposited) totalEarned += 5.00;

      // Mask referred email partially for privacy while retaining recognizability
      const rawEmail = String(item.referred_email || '');
      let displayEmail = rawEmail;
      const atIdx = rawEmail.indexOf('@');
      if (atIdx > 2) {
        displayEmail = rawEmail.slice(0, 2) + '***' + rawEmail.slice(atIdx);
      }

      return {
        username: item.referred_username || 'Member',
        email: displayEmail,
        date: item.created_at ? new Date(item.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'Recent',
        deposit_amount: parseFloat(item.deposit_amount || 0),
        bonus_awarded: deposited,
        bonus_amount: deposited ? 5.00 : 0.00,
        status: deposited ? 'Qualified ($5 Bonus Earned)' : 'Pending Deposit ($30+ needed)'
      };
    });

    return res.status(200).json({
      success: true,
      referrer_code: cleanRef,
      referrals: formatted,
      total_invited: formatted.length,
      total_earned: totalEarned
    });

  } catch (err) {
    console.error('get-referrals error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
};
