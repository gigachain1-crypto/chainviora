// api/update-balance.js
// 100% Cross-Device Real-Time Sync with Strict JWT Session Auth & Server-Authoritative Ledger Locks

const crypto = require('crypto');
const {
  applySecurityMiddleware,
  getServiceSupabaseClient,
  getServerOtpSecret,
  requireAuthenticatedUser
} = require('./_security');

async function ensureReferralBonusesCredited(supabase, profile) {
  if (!profile || !profile.referral_code) return profile;

  try {
    const cleanRef = profile.referral_code.toString().trim().toUpperCase().slice(0, 6);

    const { data: referredUsers } = await supabase
      .from('profiles')
      .select('id, email, username, usdt_balance, created_at')
      .eq('referred_by', cleanRef);

    let referralsTableRows = [];
    try {
      const { data: rows } = await supabase
        .from('referrals')
        .select('*')
        .eq('referrer_code', cleanRef);
      if (rows) referralsTableRows = rows;
    } catch (e) { }

    const existingMap = (profile.deposit_addresses && typeof profile.deposit_addresses === 'object')
      ? profile.deposit_addresses
      : {};
    const existingSync = existingMap.sync_state || {};
    const creditedUsersMap = existingSync.credited_referral_users || {};

    let newlyCreditedBonus = 0;
    const updatedCreditedUsers = { ...creditedUsersMap };

    const candidates = [];
    if (referredUsers && Array.isArray(referredUsers)) {
      referredUsers.forEach(u => candidates.push(u));
    }
    referralsTableRows.forEach(r => {
      if (!candidates.find(c => c.email && r.referred_email && c.email.toLowerCase() === r.referred_email.toLowerCase())) {
        candidates.push({
          email: r.referred_email,
          username: r.referred_username,
          usdt_balance: parseFloat(r.deposit_amount || 0),
          bonus_awarded: r.bonus_awarded
        });
      }
    });

    let existingBonusTxs = [];
    try {
      const { data: txs } = await supabase
        .from('transactions')
        .select('notes')
        .eq('user_id', profile.id)
        .eq('type', 'referral_bonus');
      if (txs) existingBonusTxs = txs;
    } catch (e) { }

    for (const refUser of candidates) {
      const refEmail = (refUser.email || '').toLowerCase().trim();
      if (!refEmail) continue;

      const userBal = parseFloat(refUser.usdt_balance || 0);
      const isQualified = userBal >= 30 || refUser.bonus_awarded === true;

      const alreadyCreditedInMap = Boolean(updatedCreditedUsers[refEmail]);
      const alreadyCreditedInTx = existingBonusTxs.some(t => t.notes && t.notes.toLowerCase().includes(refEmail));

      if (isQualified && !alreadyCreditedInMap && !alreadyCreditedInTx) {
        newlyCreditedBonus += 5.00;
        updatedCreditedUsers[refEmail] = {
          time: new Date().toISOString(),
          amount: 5.00,
          referred_user: refUser.username || refEmail
        };

        try {
          await supabase.from('referrals').upsert({
            referrer_code: cleanRef,
            referred_email: refEmail,
            referred_username: refUser.username || 'Member',
            deposit_amount: userBal,
            bonus_awarded: true,
            bonus_amount: 5.00
          }, { onConflict: 'referred_email' });
        } catch (e) { }
      }
    }

    if (newlyCreditedBonus > 0) {
      const currentBal = parseFloat(profile.usdt_balance || 0);
      const newBal = parseFloat((currentBal + newlyCreditedBonus).toFixed(2));

      const newActivities = Array.isArray(existingSync.activities) ? [...existingSync.activities] : [];
      newActivities.unshift({
        id: 'ref_' + Date.now() + '_' + crypto.randomBytes(2).toString('hex'),
        time: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) + ', ' + new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
        type: 'Referral Bonus',
        asset: 'USDT',
        amount: `+$${newlyCreditedBonus.toFixed(2)} USDT`,
        status: 'Completed',
        notes: `Referral Bonus: +$${newlyCreditedBonus.toFixed(2)} USDT from qualified referral deposit ($30+ USDT)`,
        rawAmount: newlyCreditedBonus
      });

      const newSyncState = {
        ...existingSync,
        usdt_balance: newBal,
        credited_referral_users: updatedCreditedUsers,
        activities: newActivities.slice(0, 50)
      };

      const { data: lockedBonus } = await supabase
        .from('profiles')
        .update({
          usdt_balance: newBal,
          deposit_addresses: {
            ...existingMap,
            sync_state: newSyncState
          },
          last_updated: new Date().toISOString()
        })
        .eq('id', profile.id)
        .eq('usdt_balance', profile.usdt_balance)
        .select('*');

      if (lockedBonus && lockedBonus.length > 0) {
        try {
          await supabase.from('transactions').insert({
            user_id: profile.id,
            type: 'referral_bonus',
            amount_usdt: newlyCreditedBonus,
            amount_giga: 0,
            tx_hash: '0x' + crypto.randomBytes(32).toString('hex'),
            status: 'completed',
            notes: `Referral Bonus: +$${newlyCreditedBonus.toFixed(2)} USDT from qualified referral deposit (${Object.keys(updatedCreditedUsers).join(', ')})`,
            created_at: new Date().toISOString()
          });
        } catch (e) { }

        profile.usdt_balance = newBal;
        profile.deposit_addresses = { ...existingMap, sync_state: newSyncState };
      }
    }
  } catch (err) {
    console.warn('ensureReferralBonusesCredited error:', err.message);
  }

  return profile;
}

module.exports = async (req, res) => {
  const proceed = await applySecurityMiddleware(req, res, {
    endpoint: 'update-balance',
    allowGet: true,
    rateLimit: { max: 60, windowMs: 60 * 1000 }
  });
  if (!proceed) return;

  try {
    const supabase = getServiceSupabaseClient();

    // --------------------------------------------------------------------------
    // 1. GET: Retrieve authenticated user's live state
    // --------------------------------------------------------------------------
    if (req.method === 'GET') {
      const expectedEmail = req.query.email ? req.query.email.trim().toLowerCase() : '';
      const auth = await requireAuthenticatedUser(req, res, supabase, { expectedEmail });
      if (!auth) return;

      let profile = await ensureReferralBonusesCredited(supabase, auth.profile);
      const syncState = (profile.deposit_addresses && profile.deposit_addresses.sync_state)
        ? profile.deposit_addresses.sync_state
        : {};

      const defaultUsername = profile.email
        ? 'GIGA' + (profile.email.split('@')[0].replace(/[^0-9]/g, '').slice(-6) || crypto.randomInt(100000, 1000000))
        : 'GIGA' + crypto.randomInt(100000, 1000000);

      const usdtBal = parseFloat(profile.usdt_balance ?? syncState.usdt_balance ?? 0);
      const profitBal = parseFloat(profile.lifetime_profit ?? syncState.lifetime_profit ?? 0);
      const gigaBought = parseInt(profile.giga_balance ?? syncState.total_giga_bought ?? 0, 10);
      const gigaSold = parseInt(syncState.total_giga_sold ?? 0, 10);

      let totalReferralEarned = 0;
      let totalInvitedCount = 0;
      if (profile.referral_code) {
        const cleanRef = profile.referral_code.toString().trim().toUpperCase().slice(0, 6);
        const { data: refs } = await supabase.from('profiles').select('email, usdt_balance').eq('referred_by', cleanRef);
        if (refs) {
          totalInvitedCount = refs.length;
          refs.forEach(r => {
            if (parseFloat(r.usdt_balance || 0) >= 30) totalReferralEarned += 5.00;
          });
        }
      }

      const serverPendingSells = Array.isArray(syncState.pending_sells) ? syncState.pending_sells : [];

      // Cross-reference ONLY Pending activities with transactions table by exact tx_hash or Pending status
      let resolvedActivities = Array.isArray(syncState.activities)
        ? syncState.activities.filter(a => a.txHash !== 'system_admin_config')
        : [];
      try {
        const { data: userTxs } = await supabase
          .from('transactions')
          .select('id, type, status, tx_hash, amount_usdt, notes, created_at')
          .eq('user_id', profile.id)
          .neq('type', 'admin_config');

        const extractApprovedAt = (notes) => {
          if (!notes) return null;
          const m = String(notes).match(/ApprovedAt:\s*([^\s|]+)/i);
          return m ? m[1] : null;
        };

        if (userTxs && userTxs.length > 0) {
          const txHashMap = {};
          userTxs.forEach(t => {
            if (t.tx_hash) txHashMap[t.tx_hash.toLowerCase()] = t;
          });

          let anyActivityFixed = false;
          resolvedActivities = resolvedActivities.map(act => {
            const h = (act.txHash || '').toLowerCase();
            const directMatch = h ? txHashMap[h] : null;

            if (directMatch) {
              const mappedStatus = (directMatch.status === 'completed' || directMatch.status === 'approved')
                ? 'Completed'
                : (directMatch.status === 'rejected' ? 'Rejected' : act.status);
              const approvedTime = mappedStatus === 'Completed'
                ? (act.completedAt || extractApprovedAt(directMatch.notes) || directMatch.created_at)
                : act.completedAt;
              if (act.status !== mappedStatus || (approvedTime && act.completedAt !== approvedTime)) {
                anyActivityFixed = true;
                return {
                  ...act,
                  status: mappedStatus,
                  id: act.id || directMatch.id,
                  ...(approvedTime ? { completedAt: approvedTime } : {})
                };
              }
              return act;
            }

            // Fallback match ONLY when activity is still Pending (never alter historical Completed/Rejected rows)
            if (act.status === 'Pending' && act.type && act.type.toLowerCase().includes('withdraw')) {
              const actAmt = Math.abs(parseFloat(act.rawAmount || (act.amount + '').replace(/[^0-9.-]/g, '') || 0));
              const txMatch = userTxs.find(t =>
                t.type === 'withdrawal' &&
                Math.abs(parseFloat(t.amount_usdt || 0) - actAmt) < 0.05 &&
                (!act.isoTime || Math.abs(new Date(t.created_at).getTime() - new Date(act.isoTime).getTime()) < 10 * 60 * 1000)
              );

              if (txMatch && txMatch.status !== 'pending') {
                const mappedStatus = (txMatch.status === 'completed' || txMatch.status === 'approved') ? 'Completed' : 'Rejected';
                const approvedTime = mappedStatus === 'Completed'
                  ? (act.completedAt || extractApprovedAt(txMatch.notes) || txMatch.created_at)
                  : act.completedAt;
                anyActivityFixed = true;
                return {
                  ...act,
                  status: mappedStatus,
                  txHash: txMatch.tx_hash || act.txHash,
                  id: act.id || txMatch.id,
                  ...(approvedTime ? { completedAt: approvedTime } : {})
                };
              }
            }
            return act;
          });

          if (anyActivityFixed) {
            try {
              syncState.activities = resolvedActivities;
              await supabase.from('profiles').update({
                deposit_addresses: {
                  ...profile.deposit_addresses,
                  sync_state: syncState
                }
              }).eq('id', profile.id);
            } catch (e) { }
          }
        }
      } catch (e) { }

      return res.status(200).json({
        success: true,
        user_id: profile.id,
        email: profile.email,
        username: profile.username || syncState.username || defaultUsername,
        full_name: profile.full_name || null,
        created_at: profile.created_at || null,
        referral_code: profile.referral_code || null,
        usdt_balance: isNaN(usdtBal) ? 0.00 : usdtBal,
        lifetime_profit: isNaN(profitBal) ? 0.00 : profitBal,
        giga_balance: parseFloat(profile.giga_balance || 0),
        total_giga_bought: isNaN(gigaBought) ? 0 : gigaBought,
        total_giga_sold: isNaN(gigaSold) ? 0 : gigaSold,
        referral_earned: totalReferralEarned,
        referral_count: totalInvitedCount,
        pending_sells: serverPendingSells,
        activities: resolvedActivities
      });
    }

    // --------------------------------------------------------------------------
    // 2. POST: Handle authenticated withdrawals & authoritative balance readback
    // --------------------------------------------------------------------------
    if (req.method === 'POST') {
      const body = req.body || {};
      const auth = await requireAuthenticatedUser(req, res, supabase, {
        expectedEmail: body.email || ''
      });
      if (!auth) return;

      let profile = await ensureReferralBonusesCredited(supabase, auth.profile);
      const existingMap = (profile.deposit_addresses && typeof profile.deposit_addresses === 'object')
        ? profile.deposit_addresses
        : {};
      const existingSync = existingMap.sync_state || {};

      const authoritativeUsdt = parseFloat(profile.usdt_balance || 0.00);
      const authoritativeGiga = parseFloat(profile.giga_balance || 0);
      let authoritativeProfit = parseFloat(profile.lifetime_profit || 0.00);

      let withdrawalResult = null;
      let updatedUsedTokens = Array.isArray(existingSync.used_withdrawal_tokens) ? [...existingSync.used_withdrawal_tokens] : [];

      if (body.action === 'withdrawal') {
        const otpSecret = getServerOtpSecret();
        const withdrawAmt = parseFloat(body.amount);
        const destination = String(body.destination || '').trim();
        const assetName = String(body.asset || 'USDT').trim().slice(0, 16);
        const otp = String(body.otp || '').trim();
        const otpToken = String(body.otp_token || '').trim();
        const targetEmail = auth.authEmail;

        if (!Number.isFinite(withdrawAmt) || withdrawAmt < 50 || withdrawAmt > 50000) {
          return res.status(400).json({ error: 'Withdrawal amount must be between $50.00 and $50,000.00 USDT.' });
        }
        if (!/^0x[a-fA-F0-9]{40}$/.test(destination)) {
          return res.status(400).json({ error: 'Valid BEP20 (0x...) destination wallet address is required.' });
        }
        if (!/^\d{6}$/.test(otp) || !otpToken || !otpToken.includes('.')) {
          return res.status(403).json({ error: 'Valid 6-digit Email OTP and verification token are required.' });
        }

        const [expectedHash, expiresAtStr] = otpToken.split('.');
        const expiresAt = parseInt(expiresAtStr, 10);
        if (isNaN(expiresAt) || Date.now() > expiresAt) {
          return res.status(400).json({ error: 'Withdrawal OTP has expired. Please request a new OTP.' });
        }

        const tokenSig = crypto.createHash('sha256').update(otpToken).digest('hex').slice(0, 24);
        if (updatedUsedTokens.includes(tokenSig)) {
          return res.status(409).json({ error: 'This withdrawal OTP has already been used. Please request a new OTP.' });
        }

        // Strict purpose-bound OTP verification
        const computedHash = crypto
          .createHmac('sha256', otpSecret)
          .update(`${targetEmail}:withdrawal:${otp}:${expiresAt}`)
          .digest('hex');

        const isOtpValid = /^[a-f0-9]{64}$/i.test(expectedHash) &&
          crypto.timingSafeEqual(Buffer.from(computedHash, 'hex'), Buffer.from(expectedHash, 'hex'));

        if (!isOtpValid) {
          return res.status(403).json({ error: 'Invalid withdrawal Email OTP. Authorization denied.' });
        }

        if (authoritativeProfit < withdrawAmt) {
          return res.status(400).json({ error: `Insufficient profit balance. Available: $${authoritativeProfit.toFixed(2)}` });
        }

        const nextProfit = parseFloat(Math.max(0, authoritativeProfit - withdrawAmt).toFixed(2));
        updatedUsedTokens = [tokenSig, ...updatedUsedTokens].slice(0, 30);

        const fee = parseFloat((withdrawAmt * 0.06).toFixed(2));
        const receive = parseFloat((withdrawAmt - fee).toFixed(2));
        const wTxHash = '0x' + crypto.randomBytes(32).toString('hex');
        const nowIso = new Date().toISOString();
        const wNotes = `Address: ${destination} | Net: ${receive.toFixed(2)} ${assetName} | Fee: ${fee.toFixed(2)} ${assetName}`;

        withdrawalResult = {
          id: 'w_' + Date.now() + '_' + crypto.randomBytes(2).toString('hex'),
          type: 'Withdrawal',
          asset: `${assetName} (-6% Fee)`,
          amount: `-${withdrawAmt.toFixed(2)} ${assetName}`,
          rawAmount: withdrawAmt,
          txHash: wTxHash,
          time: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) + ', ' + new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
          isoTime: nowIso,
          status: 'Pending',
          notes: wNotes
        };

        const currentActivities = Array.isArray(existingSync.activities) ? existingSync.activities : [];
        const updatedActivities = [withdrawalResult, ...currentActivities].slice(0, 50);

        const { data: lockedProfRows, error: lockErr } = await supabase
          .from('profiles')
          .update({
            lifetime_profit: nextProfit,
            deposit_addresses: {
              ...existingMap,
              sync_state: {
                ...existingSync,
                lifetime_profit: nextProfit,
                used_withdrawal_tokens: updatedUsedTokens,
                activities: updatedActivities
              }
            },
            last_updated: nowIso
          })
          .eq('id', profile.id)
          .gte('lifetime_profit', withdrawAmt)
          .eq('lifetime_profit', profile.lifetime_profit)
          .select('*');

        if (lockErr || !lockedProfRows || lockedProfRows.length === 0) {
          return res.status(409).json({ error: 'Insufficient profit balance or concurrent withdrawal already processed.' });
        }

        authoritativeProfit = nextProfit;

        await supabase.from('transactions').insert({
          user_id: profile.id,
          type: 'withdrawal',
          amount_usdt: withdrawAmt,
          amount_giga: 0,
          tx_hash: wTxHash,
          status: 'pending',
          notes: `[${assetName} (-6% Fee)] ${wNotes} (Tx: ${wTxHash.slice(0, 10)}...)`,
          created_at: nowIso
        });

        return res.status(200).json({
          success: true,
          action: 'withdrawal',
          usdt_balance: authoritativeUsdt,
          giga_balance: authoritativeGiga,
          lifetime_profit: authoritativeProfit,
          withdrawal: withdrawalResult
        });
      }

      // Non-withdrawal sync POSTs NEVER accept client-supplied activities, balances, or pending_sells
      return res.status(200).json({
        success: true,
        action: body.action || 'sync',
        usdt_balance: authoritativeUsdt,
        giga_balance: authoritativeGiga,
        lifetime_profit: authoritativeProfit,
        withdrawal: null,
        state: existingSync
      });
    }

    return res.status(405).json({ error: 'Method not allowed' });

  } catch (err) {
    console.error('update-balance error:', err.message);
    return res.status(500).json({ error: 'Internal server error' });
  }
};
