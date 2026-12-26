// api/marketplace-buy.js
// Handles GIGA purchase ($30) strictly for the authenticated user, with atomic CAS balance lock & 3-buyer queue matching

const crypto = require('crypto');
const {
  applySecurityMiddleware,
  getServiceSupabaseClient,
  requireAuthenticatedUser
} = require('./_security');

module.exports = async (req, res) => {
  const proceed = await applySecurityMiddleware(req, res, {
    endpoint: 'marketplace-buy',
    rateLimit: { max: 10, windowMs: 60 * 1000 }
  });
  if (!proceed) return;

  try {
    const supabase = getServiceSupabaseClient();
    const { email, background_order_id, idempotency_key } = req.body || {};

    const auth = await requireAuthenticatedUser(req, res, supabase, { expectedEmail: email });
    if (!auth) return;

    let buyer = auth.profile;
    const cleanEmail = auth.authEmail;
    const rawBgId = (background_order_id || idempotency_key || '').toString().trim();
    const bgOrderId = rawBgId || `GIGA-ORD-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
    const sellCode = `#SELL-${crypto.randomInt(100000, 1000000)}`;
    const cost = 30.00;

    const currentUsdt = parseFloat(buyer.usdt_balance || 0);
    if (currentUsdt < cost) {
      return res.status(400).json({
        error: `Insufficient balance! You have $${currentUsdt.toFixed(2)}, but need $30.00 to buy 1 GIGA.`
      });
    }

    const existingBuyerMap = (buyer.deposit_addresses && typeof buyer.deposit_addresses === 'object') ? buyer.deposit_addresses : {};
    const existingBuyerSync = existingBuyerMap.sync_state || {};
    const existingPending = Array.isArray(existingBuyerSync.pending_sells) ? existingBuyerSync.pending_sells : [];
    const existingProcessedIds = Array.isArray(existingBuyerSync.processed_buy_ids) ? existingBuyerSync.processed_buy_ids : [];

    if (rawBgId) {
      const existingOrder = existingPending.find(item => item.backgroundOrderId === rawBgId || item.idempotencyKey === rawBgId);
      if (existingOrder || existingProcessedIds.includes(rawBgId)) {
        const existingActivities = Array.isArray(existingBuyerSync.activities) ? existingBuyerSync.activities : [];
        const existingAct = existingOrder
          ? existingActivities.find(a => a.orderId === existingOrder.orderId)
          : null;
        return res.status(200).json({
          success: true,
          deduplicated: true,
          new_usdt_balance: currentUsdt,
          new_giga_balance: parseInt(buyer.giga_balance || 0, 10),
          tx_hash: (existingAct && existingAct.txHash) || null,
          activity: existingAct || null,
          order: existingOrder || null,
          matched_seller: null
        });
      }
    }

    if (existingBuyerSync.last_buy_at) {
      const diffMs = Date.now() - new Date(existingBuyerSync.last_buy_at).getTime();
      if (diffMs >= 0 && diffMs < 5000) {
        return res.status(429).json({
          error: 'Purchase already processed moments ago. Please wait a few seconds before buying again.'
        });
      }
    }

    const updatedUsdt = Math.max(0, parseFloat((currentUsdt - cost).toFixed(2)));
    const newGigaBalance = parseInt(buyer.giga_balance || 0, 10) + 1;
    const buyTimestampIso = new Date().toISOString();
    const buyerTxHash = '0x' + crypto.randomBytes(32).toString('hex');

    const newPendingOrder = {
      orderId: sellCode,
      backgroundOrderId: bgOrderId,
      idempotencyKey: rawBgId || bgOrderId,
      amount: 1,
      price: cost,
      profit: 50.00,
      matchedBuyers: 0,
      requiredBuyers: 3,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      status: 'Pending',
      created_at: buyTimestampIso
    };

    const newTotalBought = Math.max((parseInt(existingBuyerSync.total_giga_bought || 0, 10)) + 1, newGigaBalance);
    const existingActivities = Array.isArray(existingBuyerSync.activities) ? existingBuyerSync.activities : [];
    const buyActivity = {
      id: 'buy_' + Date.now() + '_' + crypto.randomBytes(2).toString('hex'),
      time: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) + ', ' + new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
      isoTime: buyTimestampIso,
      type: 'Buy GIGA',
      asset: '1 GIGA ($30.00)',
      amount: '-$30.00 USDT',
      status: 'Completed',
      txHash: buyerTxHash,
      notes: `Bought 1 GIGA ($30.00) — Placed in Sell Queue (${sellCode})`,
      rawAmount: 30.00,
      orderId: sellCode
    };
    const updatedActivities = [buyActivity, ...existingActivities].slice(0, 50);
    const updatedPending = [newPendingOrder, ...existingPending];
    const updatedProcessedIds = [bgOrderId, ...existingProcessedIds.filter(id => id !== bgOrderId)].slice(0, 50);

    const updatedSync = {
      ...existingBuyerSync,
      usdt_balance: updatedUsdt,
      giga_balance: newGigaBalance,
      total_giga_bought: newTotalBought,
      last_buy_at: buyTimestampIso,
      processed_buy_ids: updatedProcessedIds,
      pending_sells: updatedPending,
      activities: updatedActivities
    };

    let lockQuery = supabase
      .from('profiles')
      .update({
        usdt_balance: updatedUsdt,
        balance_usdt: updatedUsdt,
        giga_balance: newGigaBalance,
        balance_giga: newGigaBalance,
        deposit_addresses: {
          ...existingBuyerMap,
          sync_state: updatedSync
        },
        last_updated: buyTimestampIso
      })
      .eq('id', buyer.id)
      .gte('usdt_balance', cost)
      .eq('usdt_balance', buyer.usdt_balance);

    if (buyer.giga_balance !== null && buyer.giga_balance !== undefined) {
      lockQuery = lockQuery.eq('giga_balance', buyer.giga_balance);
    } else {
      lockQuery = lockQuery.is('giga_balance', null);
    }

    const { data: lockedRows, error: lockErr } = await lockQuery.select('*');

    if (lockErr || !lockedRows || lockedRows.length === 0) {
      return res.status(409).json({
        error: 'Purchase already in progress or balance changed. Please refresh and check your Sell queue.'
      });
    }
    buyer = lockedRows[0];

    let matchedSellerOrder = null;
    let sellerCompleted = false;

    try {
      const { data: otherProfiles } = await supabase
        .from('profiles')
        .select('*')
        .neq('id', buyer.id)
        .limit(50);

      if (otherProfiles && Array.isArray(otherProfiles)) {
        for (const seller of otherProfiles) {
          if (seller.email && seller.email.toLowerCase() === cleanEmail) continue;
          const sMap = (seller.deposit_addresses && typeof seller.deposit_addresses === 'object') ? seller.deposit_addresses : {};
          const sSync = sMap.sync_state || {};
          if (sSync.account_status === 'suspended') continue;

          const sPending = Array.isArray(sSync.pending_sells) ? sSync.pending_sells : [];
          const targetOrder = sPending.find(item => item.status === 'Pending' && (item.matchedBuyers || 0) < 3);
          if (targetOrder) {
            targetOrder.matchedBuyers = (targetOrder.matchedBuyers || 0) + 1;
            const isComplete = targetOrder.matchedBuyers >= 3;
            if (isComplete) {
              targetOrder.status = 'Completed';
              targetOrder.completedAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
            }

            const sellerUsdt = parseFloat(seller.usdt_balance || 0);
            const sellerProfit = parseFloat(seller.lifetime_profit || 0);
            const newSellerProfit = isComplete ? parseFloat((sellerProfit + 50.00).toFixed(2)) : sellerProfit;
            const newSellerSold = isComplete ? (parseInt(sSync.total_giga_sold || 0, 10) + 1) : (parseInt(sSync.total_giga_sold || 0, 10));

            const sActivities = Array.isArray(sSync.activities) ? [...sSync.activities] : [];
            if (isComplete) {
              sActivities.unshift({
                id: 'profit_' + Date.now() + '_' + crypto.randomBytes(2).toString('hex'),
                time: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) + ', ' + new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' }),
                type: 'Sell Profit',
                asset: 'USDT',
                amount: '+$50.00 USDT',
                status: 'Completed',
                notes: `Sell Queue ${targetOrder.orderId} completed (3 buyers matched) — +$50.00 Profit credited`,
                rawAmount: 50.00,
                orderId: targetOrder.orderId
              });
            }

            await supabase
              .from('profiles')
              .update({
                usdt_balance: sellerUsdt,
                lifetime_profit: newSellerProfit,
                deposit_addresses: {
                  ...sMap,
                  sync_state: {
                    ...sSync,
                    usdt_balance: sellerUsdt,
                    lifetime_profit: newSellerProfit,
                    total_giga_sold: newSellerSold,
                    pending_sells: sPending,
                    activities: sActivities.slice(0, 50)
                  }
                },
                last_updated: new Date().toISOString()
              })
              .eq('id', seller.id);

            if (isComplete) {
              try {
                await supabase.from('transactions').insert({
                  user_id: seller.id,
                  type: 'sell_giga',
                  amount_usdt: 50.00,
                  amount_giga: 1.0000,
                  tx_hash: '0x' + crypto.randomBytes(32).toString('hex'),
                  order_id: targetOrder.orderId,
                  status: 'completed',
                  notes: `Sell completed (3 of 3 buyers matched) — +$50.00 profit credited`,
                  created_at: new Date().toISOString()
                });
              } catch (e) { }
            }

            matchedSellerOrder = targetOrder;
            sellerCompleted = isComplete;
            break;
          }
        }
      }
    } catch (matchingErr) {
      console.warn('Marketplace matching error (non-fatal):', matchingErr.message);
    }

    try {
      await supabase.from('transactions').insert({
        user_id: buyer.id,
        type: 'buy_giga',
        amount_usdt: 30.00,
        amount_giga: 1.0000,
        tx_hash: buyerTxHash,
        order_id: sellCode,
        status: 'completed',
        notes: `Bought 1 GIGA ($30.00) — placed in sell queue (${sellCode})`,
        created_at: new Date().toISOString()
      });
    } catch (txErr) { }

    return res.status(200).json({
      success: true,
      new_usdt_balance: updatedUsdt,
      new_giga_balance: newGigaBalance,
      tx_hash: buyerTxHash,
      activity: buyActivity,
      order: newPendingOrder,
      matched_seller: matchedSellerOrder ? {
        orderId: matchedSellerOrder.orderId,
        completed: sellerCompleted
      } : null
    });

  } catch (err) {
    console.error('Marketplace buy error:', err.message);
    return res.status(500).json({ error: 'Server error processing GIGA buy' });
  }
};
