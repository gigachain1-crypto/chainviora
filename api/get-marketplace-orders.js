// api/get-marketplace-orders.js
// Fetches authenticated user's marketplace sell queue orders from Supabase profiles sync_state

const {
  applySecurityMiddleware,
  getServiceSupabaseClient,
  requireAuthenticatedUser
} = require('./_security');

module.exports = async (req, res) => {
  const proceed = await applySecurityMiddleware(req, res, {
    endpoint: 'get-marketplace-orders',
    allowGet: true,
    rateLimit: { max: 30, windowMs: 60 * 1000 }
  });
  if (!proceed) return;

  try {
    const supabase = getServiceSupabaseClient();
    const expectedEmail = req.query.email || req.body?.email || '';
    const auth = await requireAuthenticatedUser(req, res, supabase, { expectedEmail });
    if (!auth) return;

    const profile = auth.profile;
    const syncState = (profile.deposit_addresses && profile.deposit_addresses.sync_state)
      ? profile.deposit_addresses.sync_state
      : {};

    const orders = Array.isArray(syncState.pending_sells) ? syncState.pending_sells : [];

    return res.status(200).json({
      success: true,
      orders: orders
    });

  } catch (err) {
    console.error('get-marketplace-orders error:', err.message);
    return res.status(500).json({ error: 'Server error' });
  }
};
