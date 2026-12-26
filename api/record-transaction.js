// api/record-transaction.js
// Handles authenticated transaction history retrieval (GET) and safe activity logging (POST)

const crypto = require('crypto');
const {
  applySecurityMiddleware,
  getServiceSupabaseClient,
  requireAuthenticatedUser
} = require('./_security');

// Only safe UI activity notes may be posted via this endpoint; ledger entries are server-generated
const ALLOWED_POST_TYPES = ['activity'];

module.exports = async (req, res) => {
  const proceed = await applySecurityMiddleware(req, res, {
    endpoint: 'record-transaction',
    allowGet: true,
    rateLimit: { max: 25, windowMs: 60 * 1000 }
  });
  if (!proceed) return;

  try {
    const supabase = getServiceSupabaseClient();

    // --------------------------------------------------------------------------
    // GET: Fetch authenticated user's own transaction history
    // --------------------------------------------------------------------------
    if (req.method === 'GET') {
      const expectedEmail = req.query.email ? req.query.email.trim().toLowerCase() : '';
      const auth = await requireAuthenticatedUser(req, res, supabase, { expectedEmail });
      if (!auth) return;

      const { data, error } = await supabase
        .from('transactions')
        .select('id, user_id, type, amount_usdt, amount_giga, order_id, tx_hash, status, notes, asset, created_at')
        .eq('user_id', auth.profile.id)
        .neq('type', 'admin_config')
        .order('created_at', { ascending: false })
        .limit(100);

      if (error) {
        console.warn('Error fetching transactions from Supabase:', error.message);
        return res.status(200).json({ success: true, transactions: [] });
      }

      return res.status(200).json({ success: true, transactions: data || [] });
    }

    // --------------------------------------------------------------------------
    // POST: Record non-financial activity log ONLY (blocks deposit/withdrawal/buy/sell forgery)
    // --------------------------------------------------------------------------
    if (req.method === 'POST') {
      const { email, type, asset, order_id, tx_hash, notes } = req.body || {};
      const auth = await requireAuthenticatedUser(req, res, supabase, { expectedEmail: email });
      if (!auth) return;

      const cleanType = String(type || 'activity').trim().toLowerCase().replace(/\s+/g, '_');
      if (!ALLOWED_POST_TYPES.includes(cleanType)) {
        return res.status(403).json({
          error: `Direct '${cleanType}' creation is forbidden. Financial transactions are verified exclusively by dedicated server endpoints.`
        });
      }

      const finalTxHash = (tx_hash && /^0x[a-fA-F0-9]{16,64}$/.test(String(tx_hash).trim()))
        ? String(tx_hash).trim()
        : ('0x' + crypto.randomBytes(32).toString('hex'));

      const payload = {
        user_id: auth.profile.id,
        type: 'activity',
        amount_usdt: 0,
        amount_giga: 0,
        order_id: order_id ? String(order_id).slice(0, 64) : null,
        tx_hash: finalTxHash,
        status: 'completed',
        notes: String(notes || (asset ? `[${asset}] activity` : 'activity')).slice(0, 500),
        created_at: new Date().toISOString()
      };

      const { data, error } = await supabase
        .from('transactions')
        .insert(payload)
        .select();

      if (error) {
        return res.status(500).json({ error: 'Could not record activity' });
      }

      return res.status(200).json({
        success: true,
        transaction: data ? data[0] : null
      });
    }

    return res.status(405).json({ error: 'Method not allowed' });
  } catch (err) {
    console.error('record-transaction fatal:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
};
