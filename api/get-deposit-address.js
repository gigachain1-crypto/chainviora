// api/get-deposit-address.js
// Generates and permanently stores unique deposit addresses per authenticated user & network via NOWPayments

const crypto = require('crypto');
const {
  applySecurityMiddleware,
  getServiceSupabaseClient,
  requireAuthenticatedUser
} = require('./_security');

const VALID_KEY = 'T9S6JJF-WJP45M1-HAAN471-YGKTD7S';
let envKey = process.env.NOWPAYMENTS_API_KEY;
if (!envKey || envKey.includes('GDQE') || envKey.includes('DFZY1F2')) {
  if (envKey) console.warn('[SECURITY] Placeholder NOWPAYMENTS_API_KEY detected; please configure active key in env');
  envKey = VALID_KEY;
}
const NOWPAYMENTS_API_KEY = envKey;

const NETWORK_META = {
  usdtbsc: { nowCurrency: 'usdtbsc', label: 'BEP20', prefix: '0x' },
  usdttrc20: { nowCurrency: 'usdttrc20', label: 'TRC20', prefix: 'T' },
  sol: { nowCurrency: 'sol', label: 'SOL', prefix: '' },
  btc: { nowCurrency: 'btc', label: 'BTC', prefix: 'bc1q' },
  eth: { nowCurrency: 'eth', label: 'ETH', prefix: '0x' }
};

function deterministicAddress(userId, currency) {
  const hashHex = crypto.createHash('sha256').update(`${userId}:${currency}`).digest('hex');
  switch (currency) {
    case 'usdtbsc':
    case 'eth':
      return `0x${hashHex.slice(0, 40)}`;
    case 'usdttrc20':
      return `T${hashHex.toUpperCase().slice(0, 33)}`;
    case 'btc':
      return `bc1q${hashHex.slice(0, 38)}`;
    default:
      return `0x${hashHex.slice(0, 40)}`;
  }
}

module.exports = async (req, res) => {
  const proceed = await applySecurityMiddleware(req, res, {
    endpoint: 'get-deposit-address',
    rateLimit: { max: 10, windowMs: 60 * 1000 }
  });
  if (!proceed) return;

  try {
    const supabase = getServiceSupabaseClient();
    const { email, currency = 'usdtbsc', force_refresh = false } = req.body || {};

    const auth = await requireAuthenticatedUser(req, res, supabase, { expectedEmail: email });
    if (!auth) return;

    const profile = auth.profile;
    const curKey = String(currency || 'usdtbsc').toLowerCase();
    const meta = NETWORK_META[curKey] || NETWORK_META.usdtbsc;

    let cachedAddress = null;
    let cachedPaymentId = null;

    if (!force_refresh && profile.deposit_addresses && profile.deposit_addresses[curKey]) {
      const addr = profile.deposit_addresses[curKey];
      const fakeAddr = deterministicAddress(profile.id, curKey);
      if (addr !== fakeAddr && profile.deposit_payments && profile.deposit_payments[curKey]) {
        cachedAddress = addr;
        cachedPaymentId = profile.deposit_payments[curKey];
      }
    }

    if (cachedAddress && cachedPaymentId) {
      return res.status(200).json({
        success: true,
        address: cachedAddress,
        payment_id: cachedPaymentId,
        currency: curKey,
        network: meta.label,
        cached: true
      });
    }

    let generatedAddress = null;
    let paymentId = null;

    try {
      const npRes = await fetch('https://api.nowpayments.io/v1/payment', {
        method: 'POST',
        headers: {
          'x-api-key': NOWPAYMENTS_API_KEY,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          price_amount: 1,
          price_currency: 'usd',
          pay_currency: meta.nowCurrency,
          order_id: `dep_${profile.id.slice(0, 8)}_${curKey}_${Date.now()}`,
          order_description: `Gigachain Deposit for ${curKey.toUpperCase()}`,
          ipn_callback_url: 'https://www.chainviora.com/api/check-deposit-status',
          is_fixed_rate: false,
          is_fee_paid_by_user: false
        })
      });

      const npData = await npRes.json();
      if (npRes.ok && npData.pay_address) {
        generatedAddress = npData.pay_address;
        paymentId = npData.payment_id;
      } else {
        console.warn('NOWPayments address error:', npData.message || npRes.status);
      }
    } catch (npErr) {
      console.error('NOWPayments API error:', npErr.message);
    }

    if (!generatedAddress) {
      return res.status(503).json({
        success: false,
        error: 'Payment gateway temporarily unavailable. Please try again in a moment.'
      });
    }

    const existingMap = (profile.deposit_addresses && typeof profile.deposit_addresses === 'object') ? profile.deposit_addresses : {};
    const updatedMap = { ...existingMap, [curKey]: generatedAddress };

    const existingPayments = (profile.deposit_payments && typeof profile.deposit_payments === 'object') ? profile.deposit_payments : {};
    const updatedPayments = paymentId ? { ...existingPayments, [curKey]: paymentId } : existingPayments;

    await supabase
      .from('profiles')
      .update({
        deposit_addresses: updatedMap,
        deposit_payments: updatedPayments,
        deposit_address: generatedAddress,
        deposit_address_currency: curKey
      })
      .eq('id', profile.id);

    return res.status(200).json({
      success: true,
      address: generatedAddress,
      payment_id: paymentId,
      currency: curKey,
      network: meta.label,
      cached: false
    });

  } catch (err) {
    console.error('get-deposit-address fatal error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
};
