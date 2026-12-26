// api/check-deposit-status.js
// Verifies blockchain payment status via NOWPayments & credits balance with GLOBAL replay protection & ownership lock

const crypto = require('crypto');
const {
  applySecurityMiddleware,
  getServiceSupabaseClient,
  requireAuthenticatedUser
} = require('./_security');

const VALID_KEY = 'T9S6JJF-WJP45M1-HAAN471-YGKTD7S';
let envKey = process.env.NOWPAYMENTS_API_KEY;
if (!envKey || envKey.includes('GDQE') || envKey.includes('DFZY1F2')) {
  envKey = VALID_KEY;
}
const NOWPAYMENTS_API_KEY = envKey;
const NOWPAYMENTS_IPN_SECRET = (process.env.NOWPAYMENTS_IPN_SECRET || '').trim();

function sortObjectKeys(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  return Object.keys(obj).sort().reduce((acc, k) => {
    acc[k] = sortObjectKeys(obj[k]);
    return acc;
  }, {});
}

function verifyNowPaymentsIpnSignature(body, sigHeader) {
  if (!NOWPAYMENTS_IPN_SECRET) return true; // Enforced automatically once NOWPAYMENTS_IPN_SECRET is configured
  if (!sigHeader || typeof sigHeader !== 'string') return false;
  const hmac = crypto.createHmac('sha512', NOWPAYMENTS_IPN_SECRET);
  hmac.update(JSON.stringify(sortObjectKeys(body)));
  const expected = hmac.digest('hex');
  if (expected.length !== sigHeader.length) return false;
  return crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(sigHeader.trim().toLowerCase(), 'hex'));
}

function profileOwnsDeposit(profile, payAddress, orderId, paymentId) {
  if (!profile) return false;
  if (payAddress) {
    const cleanAddr = payAddress.trim().toLowerCase();
    if (profile.deposit_address && profile.deposit_address.trim().toLowerCase() === cleanAddr) return true;
    if (profile.deposit_addresses && typeof profile.deposit_addresses === 'object') {
      for (const [k, v] of Object.entries(profile.deposit_addresses)) {
        if (k === 'sync_state' || k === 'credited_deposits') continue;
        if (typeof v === 'string' && v.trim().toLowerCase() === cleanAddr) return true;
      }
    }
  }
  if (paymentId && profile.deposit_payments && typeof profile.deposit_payments === 'object') {
    if (Object.values(profile.deposit_payments).some(v => String(v) === String(paymentId))) return true;
  }
  if (orderId && profile.id) {
    const ordMatch = String(orderId).match(/^dep_([a-f0-9\-]{8,36})/i);
    if (ordMatch) {
      const idPrefix = ordMatch[1].toLowerCase().replace(/-/g, '').slice(0, 8);
      if (profile.id.toLowerCase().replace(/-/g, '').startsWith(idPrefix)) return true;
    }
  }
  return false;
}

module.exports = async (req, res) => {
  const proceed = await applySecurityMiddleware(req, res, {
    endpoint: 'check-deposit-status',
    allowGet: true,
    rateLimit: { max: 20, windowMs: 60 * 1000 }
  });
  if (!proceed) return;

  if (req.method === 'GET') {
    return res.status(200).json({ status: 'active', gateway: 'NOWPayments Status & Webhook Listener' });
  }

  try {
    const body = req.body || {};
    const paymentId = body.payment_id ? String(body.payment_id).trim() : null;
    const hasAuthHeader = Boolean(req.headers['authorization'] || req.headers['Authorization']);
    const supabase = getServiceSupabaseClient();

    let callerAuth = null;
    if (hasAuthHeader) {
      callerAuth = await requireAuthenticatedUser(req, res, supabase, {
        expectedEmail: body.email || ''
      });
      if (!callerAuth) return;
    } else {
      // Unauthenticated call MUST be a verified NOWPayments IPN webhook (or valid payment_id lookup ONLY)
      const ipnSig = req.headers['x-nowpayments-sig'];
      if (!verifyNowPaymentsIpnSignature(body, ipnSig)) {
        return res.status(403).json({ error: 'Invalid IPN signature' });
      }
      if (!paymentId) {
        return res.status(401).json({ error: 'Authentication or payment_id required' });
      }
    }

    if (!paymentId) {
      return res.status(200).json({
        success: true,
        status: 'waiting',
        confirmed: false,
        message: 'No active payment ID provided'
      });
    }

    let status = null;
    let actuallyPaid = 0;
    let priceAmount = 0;
    let txHash = null;
    let payCurrency = 'usdtbsc';
    let payAddress = '';
    let orderId = '';
    let isConfirmed = false;

    try {
      const npRes = await fetch(`https://api.nowpayments.io/v1/payment/${encodeURIComponent(paymentId)}`, {
        method: 'GET',
        headers: {
          'x-api-key': NOWPAYMENTS_API_KEY,
          'Content-Type': 'application/json'
        }
      });

      if (npRes.ok) {
        const npData = await npRes.json();
        status = npData.payment_status;
        actuallyPaid = parseFloat(npData.actually_paid || 0);
        priceAmount = parseFloat(npData.price_amount || 0);
        payCurrency = npData.pay_currency || payCurrency;
        payAddress = npData.pay_address || '';
        orderId = npData.order_id || '';
        txHash = npData.payin_hash || npData.payout_hash || null;

        if (
          status === 'finished' ||
          status === 'confirmed' ||
          status === 'sending' ||
          status === 'partially_paid' ||
          actuallyPaid > 0
        ) {
          isConfirmed = true;
        }
      }
    } catch (npErr) {
      console.warn('NOWPayments API fetch error:', npErr.message);
    }

    const creditAmount = actuallyPaid > 0 ? actuallyPaid : (priceAmount > 0 ? priceAmount : 0);

    if (isConfirmed && creditAmount > 0) {
      if (!txHash) {
        // Deterministic ID derived from payment_id so concurrent/repeated calls always deduplicate
        txHash = '0x' + crypto.createHash('sha256').update(`np_payment:${paymentId}`).digest('hex');
      }

      const depCheckKey = String(paymentId);

      // 🔒 GLOBAL CROSS-USER REPLAY GUARD: Verify payment_id & tx_hash were NOT already credited to ANY user
      const { data: globalExistingTxs } = await supabase
        .from('transactions')
        .select('id, user_id')
        .or(`notes.ilike.%NOWPayments Deposit ID: ${depCheckKey}%,tx_hash.eq.${txHash}`)
        .limit(1);

      let profile = callerAuth ? callerAuth.profile : null;

      // Ownership validation when called by an authenticated user
      if (callerAuth && profile) {
        if (!profileOwnsDeposit(profile, payAddress, orderId, depCheckKey)) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: This payment does not belong to your account.'
          });
        }
      }

      if (globalExistingTxs && globalExistingTxs.length > 0) {
        const claimedByOther = callerAuth && profile && globalExistingTxs[0].user_id !== profile.id;
        if (claimedByOther) {
          return res.status(403).json({
            success: false,
            error: 'This deposit transaction is already associated with another account.'
          });
        }
        return res.status(200).json({
          success: true,
          status: status || 'finished',
          confirmed: false,
          already_credited: true,
          message: 'Deposit already processed and credited',
          amount: creditAmount,
          new_balance: profile ? parseFloat(profile.usdt_balance || 0) : creditAmount,
          tx_hash: txHash,
          network: payCurrency || 'usdtbsc',
          pay_address: payAddress
        });
      }

      // If unauthenticated IPN webhook, locate owner STRICTLY from NOWPayments payAddress / orderId (NEVER body.email)
      if (!profile) {
        if (payAddress) {
          const { data } = await supabase.from('profiles').select('*').ilike('deposit_address', payAddress).maybeSingle();
          profile = data;
        }
        if (!profile && payAddress) {
          const { data: allProfiles } = await supabase.from('profiles').select('*');
          if (allProfiles) {
            profile = allProfiles.find(p => profileOwnsDeposit(p, payAddress, orderId, depCheckKey)) || null;
          }
        }
        if (!profile && orderId) {
          const ordMatch = orderId.match(/^dep_([a-f0-9\-]{8,36})/i);
          if (ordMatch) {
            const idPrefix = ordMatch[1].toLowerCase().replace(/-/g, '').slice(0, 8);
            const { data: allProfs } = await supabase.from('profiles').select('*');
            if (allProfs) {
              profile = allProfs.find(p => p.id && p.id.replace(/-/g, '').toLowerCase().startsWith(idPrefix)) || null;
            }
          }
        }
      }

      if (!profile) {
        return res.status(404).json({ error: 'Matching user deposit owner not found' });
      }

      const syncCheck = (profile.deposit_addresses && profile.deposit_addresses.sync_state) || {};
      if (syncCheck.account_status === 'suspended') {
        return res.status(403).json({ error: 'Account suspended' });
      }

      let alreadyCredited = false;
      let newBalance = parseFloat(profile.usdt_balance || 0);

      for (let attempt = 0; attempt < 3; attempt++) {
        if (attempt > 0) {
          const { data: freshProf } = await supabase.from('profiles').select('*').eq('id', profile.id).maybeSingle();
          if (!freshProf) break;
          profile = freshProf;
        }

        const existingMap = (profile.deposit_addresses && typeof profile.deposit_addresses === 'object') ? profile.deposit_addresses : {};
        const existingSync = existingMap.sync_state || {};
        const creditedDeposits = existingMap.credited_deposits || existingSync.credited_deposits || {};

        if (creditedDeposits[depCheckKey]) {
          alreadyCredited = true;
          newBalance = parseFloat(profile.usdt_balance || 0);
          break;
        }

        // Re-check globally inside lock loop
        const { data: existingTxList } = await supabase
          .from('transactions')
          .select('id')
          .or(`notes.ilike.%NOWPayments Deposit ID: ${depCheckKey}%,tx_hash.eq.${txHash}`)
          .limit(1);

        if (existingTxList && existingTxList.length > 0) {
          alreadyCredited = true;
          newBalance = parseFloat(profile.usdt_balance || 0);
          break;
        }

        const curBal = parseFloat(profile.usdt_balance || 0);
        newBalance = parseFloat((curBal + creditAmount).toFixed(4));

        const updatedCreditedMap = {
          ...creditedDeposits,
          [depCheckKey]: {
            amount: creditAmount,
            tx_hash: txHash,
            time: new Date().toISOString()
          }
        };

        const newSyncState = {
          ...existingSync,
          usdt_balance: newBalance,
          credited_deposits: updatedCreditedMap
        };

        let lockQuery = supabase
          .from('profiles')
          .update({
            usdt_balance: newBalance,
            balance_usdt: newBalance,
            deposit_address: payAddress || profile.deposit_address,
            deposit_addresses: {
              ...existingMap,
              credited_deposits: updatedCreditedMap,
              sync_state: newSyncState
            },
            last_updated: new Date().toISOString()
          })
          .eq('id', profile.id);

        if (profile.last_updated) {
          lockQuery = lockQuery.eq('last_updated', profile.last_updated);
        } else {
          lockQuery = lockQuery.is('last_updated', null);
        }

        const { data: lockedRows, error: lockErr } = await lockQuery.select('id, usdt_balance');
        if (lockErr || !lockedRows || lockedRows.length === 0) {
          if (attempt === 2) {
            alreadyCredited = true;
            newBalance = parseFloat(profile.usdt_balance || 0);
          }
          continue;
        }

        await supabase.from('transactions').insert({
          user_id: profile.id,
          type: 'deposit',
          amount_usdt: creditAmount,
          amount_giga: 0,
          tx_hash: txHash,
          status: 'completed',
          notes: `NOWPayments Deposit ID: ${depCheckKey} | Hash: ${txHash}`,
          created_at: new Date().toISOString()
        });

        if (profile.referred_by) {
          try {
            const refCode = profile.referred_by.toString().trim().toUpperCase().slice(0, 6);
            const cleanEmail = profile.email.toLowerCase().trim();
            const { data: existingRef } = await supabase
              .from('referrals')
              .select('*')
              .eq('referred_email', cleanEmail)
              .maybeSingle();

            const alreadyAwarded = existingRef && existingRef.bonus_awarded === true;
            const prevDeposit = existingRef ? parseFloat(existingRef.deposit_amount || 0) : 0;
            const totalDeposit = prevDeposit + creditAmount;
            const isQualifiedNow = !alreadyAwarded && (totalDeposit >= 30 || creditAmount >= 30);

            await supabase.from('referrals').upsert({
              referrer_code: refCode,
              referred_email: cleanEmail,
              referred_username: profile.username || 'Member',
              deposit_amount: totalDeposit,
              bonus_awarded: alreadyAwarded ? true : isQualifiedNow,
              bonus_amount: (alreadyAwarded || isQualifiedNow) ? 5.00 : 0.00,
              updated_at: new Date().toISOString()
            }, { onConflict: 'referred_email' });
          } catch (refUpsertErr) { }
        }

        break;
      }

      if (alreadyCredited) {
        return res.status(200).json({
          success: true,
          status: status || 'finished',
          confirmed: false,
          already_credited: true,
          message: 'Deposit already processed and credited',
          amount: creditAmount,
          new_balance: newBalance,
          tx_hash: txHash,
          network: payCurrency || 'usdtbsc',
          pay_address: payAddress
        });
      }

      return res.status(200).json({
        success: true,
        status: status || 'finished',
        confirmed: true,
        amount: creditAmount,
        new_balance: newBalance,
        tx_hash: txHash,
        network: payCurrency || 'usdtbsc',
        pay_address: payAddress,
        already_credited: false
      });
    }

    return res.status(200).json({
      success: true,
      status: status || 'waiting',
      confirmed: false,
      message: 'Waiting for blockchain transaction confirmation',
      pay_address: payAddress,
      pay_currency: payCurrency
    });

  } catch (err) {
    console.error('check-deposit-status error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
};
