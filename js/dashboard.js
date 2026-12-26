/* ==============================================================================
   GIGACHAIN - User Dashboard & Vault Management (Deposit / Withdrawal)
   ============================================================================== */

// Remove splash screen after dashboard is fully ready
(function removeSplash() {
  const minSplashTime = 3000;
  function doRemove() {
    const splash = document.getElementById('giga-splash-screen');
    if (!splash) return;
    splash.style.opacity = '0';
    setTimeout(() => { if (splash.parentNode) splash.parentNode.removeChild(splash); }, 600);
  }
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      const elapsed = Date.now() - (window._gigaSplashStartTime || 0);
      const wait = Math.max(minSplashTime - elapsed, 800);
      setTimeout(doRemove, wait);
    });
  } else {
    const elapsed = Date.now() - (window._gigaSplashStartTime || 0);
    const wait = Math.max(minSplashTime - elapsed, 800);
    setTimeout(doRemove, wait);
  }
})();


document.addEventListener('DOMContentLoaded', () => {
  initDashboardUser();
  initDepositModal();
  initWithdrawModal();
  initDashboardCanvas();
  initCopyActions();
  initReferralSystem();
  initBuySellMarket();
  initUserActivityHistory();
  initNotificationSystem();
  initAboutUsModal();
  initUserProfileModal();
  initBottomNavigation();
});

// State
let currentUser = {
  id: null, // Will be set from localStorage (persistent UUID per device)
  username: 'GIGA' + Math.floor(100000 + Math.random() * 900000),
  fullName: '',
  createdAt: null,
  email: 'crypto.member@chainviora.com',
  referralCode: Math.floor(100000 + Math.random() * 900000).toString(),
  gigaBalance: 0.00,
  usdtBalance: 0.00,
  lifetimeProfit: 0.00
};

// Generate or retrieve persistent user UUID (stays same across sessions)
function getOrCreateUserId() {
  let uid = localStorage.getItem('chainviora_user_uid');
  if (!uid) {
    // Generate a UUID v4-like string
    uid = 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      const r = Math.random() * 16 | 0;
      const v = c === 'x' ? r : (r & 0x3 | 0x8);
      return v.toString(16);
    });
    localStorage.setItem('chainviora_user_uid', uid);
  }
  return uid;
}

const GIGA_PRICE = 30.00;

// ─── Secure Auth Session Helpers (JWT Bearer + Auto-Refresh) ─────────────────
function getStoredAccessToken() {
  try {
    const direct = localStorage.getItem('giga_access_token');
    if (direct && direct.split('.').length === 3) return direct;
    const sbRaw = localStorage.getItem('sb-bhcddgzlzyzovecccmrj-auth-token');
    if (sbRaw) {
      const parsed = JSON.parse(sbRaw);
      if (parsed && parsed.access_token) return parsed.access_token;
    }
  } catch (e) { }
  return null;
}

function saveDashboardAuthTokens(session, user) {
  try {
    if (session && session.access_token) {
      localStorage.setItem('giga_access_token', session.access_token);
      if (session.refresh_token) localStorage.setItem('giga_refresh_token', session.refresh_token);
      if (session.expires_at) {
        localStorage.setItem('giga_token_expires_at', String(session.expires_at));
      } else if (session.expires_in) {
        localStorage.setItem('giga_token_expires_at', String(Math.floor(Date.now() / 1000) + Number(session.expires_in)));
      }
    }
    if (user && user.id) {
      localStorage.setItem('supabase_user_id', user.id);
    }
  } catch (e) { }
}

function clearDashboardSessionAndRedirect(reason) {
  try {
    localStorage.removeItem('giga_access_token');
    localStorage.removeItem('giga_refresh_token');
    localStorage.removeItem('giga_token_expires_at');
    localStorage.removeItem('supabase_user_id');
    localStorage.removeItem('gigachain_current_user');
    localStorage.removeItem('gigachain_username');
  } catch (e) { }
  if (!window._redirectingToAuth) {
    window._redirectingToAuth = true;
    try { showToast(reason || 'Session expired. Please log in again.', 'error'); } catch (e) { }
    setTimeout(() => { window.location.href = 'index.html'; }, 700);
  }
}

async function refreshDashboardAccessToken() {
  if (window._gigaTokenRefreshPromise) return window._gigaTokenRefreshPromise;
  const refreshToken = localStorage.getItem('giga_refresh_token');
  if (!refreshToken) return null;

  window._gigaTokenRefreshPromise = (async () => {
    try {
      const res = await fetch('/api/confirm-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'refresh', refresh_token: refreshToken })
      });
      if (!res.ok) return null;
      const data = await res.json();
      if (data && data.success && data.session && data.session.access_token) {
        saveDashboardAuthTokens(data.session, data.user);
        return data.session.access_token;
      }
      return null;
    } catch (e) {
      return null;
    } finally {
      window._gigaTokenRefreshPromise = null;
    }
  })();

  return window._gigaTokenRefreshPromise;
}

async function authFetch(url, options = {}) {
  let token = getStoredAccessToken();
  const expiresAt = parseInt(localStorage.getItem('giga_token_expires_at') || '0', 10);
  const nowSec = Math.floor(Date.now() / 1000);

  if (!token || (expiresAt > 0 && nowSec >= expiresAt - 90)) {
    const refreshed = await refreshDashboardAccessToken();
    if (refreshed) token = refreshed;
  }

  if (!token) {
    clearDashboardSessionAndRedirect('Security upgrade: Please sign in to verify your session.');
    throw new Error('Authentication required');
  }

  const headers = { ...(options.headers || {}), Authorization: `Bearer ${token}` };
  let res = await fetch(url, { ...options, headers });

  if (res.status === 401) {
    const refreshed = await refreshDashboardAccessToken();
    if (refreshed) {
      const retryHeaders = { ...(options.headers || {}), Authorization: `Bearer ${refreshed}` };
      res = await fetch(url, { ...options, headers: retryHeaders });
    }
    if (res.status === 401) {
      clearDashboardSessionAndRedirect('Your session expired. Please sign in again.');
    }
  }

  return res;
}

/* --------------------------------------------------------------------------
   1. User Session & Balance Display
   -------------------------------------------------------------------------- */
function initDashboardUser() {
  // Verify valid signed session exists before initializing dashboard
  const savedUserCheck = localStorage.getItem('gigachain_current_user');
  const hasAnyToken = Boolean(getStoredAccessToken() || localStorage.getItem('giga_refresh_token'));
  if (!savedUserCheck || !hasAnyToken) {
    clearDashboardSessionAndRedirect('Please sign in to access your dashboard.');
    return;
  }

  // Set persistent user ID first
  currentUser.id = getOrCreateUserId();

  // 🚀 OFFICIAL LAUNCH RESET: Reset all test-purchased GIGA to 0 across all local caches
  const LAUNCH_CLEAN_KEY = 'gigachain_fresh_launch_clean_v1';
  if (!localStorage.getItem(LAUNCH_CLEAN_KEY)) {
    currentUser.gigaBalance = 0;
    currentUser.totalGigaBought = 0;
    currentUser.totalGigaSold = 0;

    try {
      Object.keys(localStorage).forEach(k => {
        if (k.startsWith('cv_sells_')) localStorage.setItem(k, JSON.stringify([]));
        if (k.startsWith('cv_pool_')) localStorage.removeItem(k);
        if (k.startsWith('cv_balance_')) {
          try {
            const b = JSON.parse(localStorage.getItem(k) || '{}');
            b.giga = 0;
            b.totalGigaBought = 0;
            b.totalGigaSold = 0;
            localStorage.setItem(k, JSON.stringify(b));
          } catch (e) { }
        }
      });
      localStorage.setItem(LAUNCH_CLEAN_KEY, 'true');
    } catch (cleanErr) { }
  }

  const savedUserJson = localStorage.getItem('gigachain_current_user');
  if (savedUserJson) {
    try {
      const parsed = JSON.parse(savedUserJson);
      if (parsed.username) currentUser.username = parsed.username;
      if (parsed.email) currentUser.email = parsed.email;
      if (parsed.fullName) currentUser.fullName = parsed.fullName;
      if (parsed.createdAt) currentUser.createdAt = parsed.createdAt;
      if (parsed.referralCode) currentUser.referralCode = parsed.referralCode;

      // ✅ FULL DATA ISOLATION: Use email-keyed localStorage for balances
      const emailKey = parsed.email
        ? parsed.email.toLowerCase().replace(/[^a-z0-9]/g, '_')
        : 'guest';

      const KEY_BAL = `cv_balance_${emailKey}`;
      const savedBal = localStorage.getItem(KEY_BAL);

      if (savedBal) {
        try {
          const bal = JSON.parse(savedBal);
          currentUser.gigaBalance = parseFloat(bal.giga) || 0;
          currentUser.usdtBalance = parseFloat(bal.usdt) || 0;
          currentUser.lifetimeProfit = parseFloat(bal.profit) || 0;
          currentUser.totalGigaBought = parseInt(bal.totalGigaBought !== undefined ? bal.totalGigaBought : (bal.giga || 0), 10) || 0;
          currentUser.totalGigaSold = parseInt(bal.totalGigaSold, 10) || 0;
        } catch (e) {
          currentUser.gigaBalance = 0;
          currentUser.usdtBalance = 0;
          currentUser.lifetimeProfit = 0;
          currentUser.totalGigaBought = 0;
          currentUser.totalGigaSold = 0;
        }
      } else {
        // Brand new user on this device — start at zero
        currentUser.gigaBalance = 0;
        currentUser.usdtBalance = 0;
        currentUser.lifetimeProfit = 0;
        currentUser.totalGigaBought = 0;
        currentUser.totalGigaSold = 0;
        localStorage.setItem(KEY_BAL, JSON.stringify({ giga: 0, usdt: 0, profit: 0, totalGigaBought: 0, totalGigaSold: 0 }));
      }

      // Store current email key for balance saves
      currentUser._emailKey = emailKey;

    } catch (e) {
      console.warn('Error reading saved session:', e);
      currentUser.gigaBalance = 0;
      currentUser.usdtBalance = 0;
      currentUser.lifetimeProfit = 0;
      currentUser.totalGigaBought = 0;
      currentUser.totalGigaSold = 0;
    }
  } else {
    currentUser.gigaBalance = 0;
    currentUser.usdtBalance = 0;
    currentUser.lifetimeProfit = 0;
    currentUser.totalGigaBought = 0;
    currentUser.totalGigaSold = 0;
  }

  // Ensure user always has a 6-digit referral code
  if (!currentUser.referralCode) {
    currentUser.referralCode = Math.floor(100000 + Math.random() * 900000).toString();
  }
  localStorage.setItem('gigachain_current_user', JSON.stringify(currentUser));

  // DOM Elements
  const headerUsername = document.getElementById('headerUsername');
  const headerUserEmail = document.getElementById('headerUserEmail');
  const welcomeUsername = document.getElementById('welcomeUsername');

  if (headerUsername) headerUsername.textContent = currentUser.username;
  if (headerUserEmail) headerUserEmail.textContent = currentUser.email;
  if (welcomeUsername) welcomeUsername.textContent = currentUser.username;

  updateBalanceDisplays();

  // ─── Cross-Device Real-Time Sync via Supabase API (Desktop <-> Mobile) ───────
  async function syncCrossDeviceState() {
    if (!currentUser.email || window._isExecutingBuyGiga) return;
    try {
      const res = await authFetch(`/api/update-balance?email=${encodeURIComponent(currentUser.email)}`);
      if (!res.ok) return;
      const data = await res.json();
      if (window._isExecutingBuyGiga) return;
      if (data && data.success) {
        if (data.user_id) {
          currentUser.id = data.user_id;
          localStorage.setItem('supabase_user_id', data.user_id);
        }
        // 1. Username sync
        if (data.username && data.username !== currentUser.username) {
          currentUser.username = data.username;
          if (headerUsername) headerUsername.textContent = data.username;
          if (welcomeUsername) welcomeUsername.textContent = data.username;
        }

        // Store profile details for Profile modal
        if (data.full_name) currentUser.fullName = data.full_name;
        if (data.created_at) currentUser.createdAt = data.created_at;
        if (data.email) currentUser.email = data.email;
        if (data.referral_code) currentUser.referralCode = data.referral_code;

        // 2. Balances & Counters sync
        if (data.usdt_balance !== undefined) {
          currentUser.usdtBalance = parseFloat(data.usdt_balance);
        }
        if (data.referral_earned !== undefined) {
          const earnedEl = document.getElementById('totalReferralEarned');
          if (earnedEl) earnedEl.textContent = `$${parseFloat(data.referral_earned).toFixed(2)}`;
        }
        if (data.referral_count !== undefined) {
          const countEl = document.getElementById('totalReferralsCount');
          if (countEl) countEl.textContent = data.referral_count;
        }
        if (data.lifetime_profit !== undefined) {
          currentUser.lifetimeProfit = parseFloat(data.lifetime_profit);
        }
        if (data.total_giga_bought !== undefined) {
          currentUser.totalGigaBought = parseInt(data.total_giga_bought, 10);
          currentUser.gigaBalance = currentUser.totalGigaBought;
        }
        if (data.total_giga_sold !== undefined) {
          currentUser.totalGigaSold = parseInt(data.total_giga_sold, 10);
        }

        const emailKey = currentUser.email
          ? currentUser.email.toLowerCase().replace(/[^a-z0-9]/g, '_')
          : (currentUser._emailKey || 'guest');

        // 3. Sells queue sync (server-authoritative — clears any stale local duplicate orders)
        if (Array.isArray(data.pending_sells)) {
          localStorage.setItem(`cv_sells_${emailKey}`, JSON.stringify(data.pending_sells));
        }

        // 4. Activities sync
        if (Array.isArray(data.activities)) {
          localStorage.setItem(`cv_txs_${emailKey}`, JSON.stringify(data.activities));
          if (typeof renderUserTransactionsTable === 'function') {
            renderUserTransactionsTable();
          }
          if (typeof syncTransactionsFromDb === 'function') {
            syncTransactionsFromDb();
          }
        }

        // 5. Save synced state to localStorage
        localStorage.setItem(`cv_balance_${emailKey}`, JSON.stringify({
          giga: currentUser.gigaBalance,
          usdt: currentUser.usdtBalance,
          profit: currentUser.lifetimeProfit,
          totalGigaBought: currentUser.totalGigaBought,
          totalGigaSold: currentUser.totalGigaSold
        }));
        localStorage.setItem('gigachain_current_user', JSON.stringify(currentUser));

        // 6. Update all UI card displays and pending sells queue
        updateBalanceDisplays();
        if (typeof window.renderPendingSellsGlobal === 'function') {
          window.renderPendingSellsGlobal();
        }
      }
    } catch (err) {
      console.warn('Cross-device sync check notice:', err.message);
    }
  }

  // Initial immediate cross-device sync
  syncCrossDeviceState();

  // Periodic real-time background sync every 10 seconds
  setInterval(syncCrossDeviceState, 10000);

  // Sync when user returns to tab / phone screen wakes up
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      syncCrossDeviceState();
    }
  });

  // Logout Action (Show full GIGACHAIN flash splash loading screen immediately on click)
  const logoutBtn = document.getElementById('logoutBtn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', async () => {
      if (logoutBtn.disabled) return;
      logoutBtn.disabled = true;

      // Immediately show full-screen GIGACHAIN splash loading screen
      try {
        const existingSplash = document.getElementById('giga-splash-screen');
        if (existingSplash && existingSplash.parentNode) {
          existingSplash.parentNode.removeChild(existingSplash);
        }
        if (typeof window.injectGigaSplash === 'function') {
          window.injectGigaSplash('Logging out securely...');
        }
      } catch (e) { }

      localStorage.removeItem('gigachain_current_user');
      localStorage.removeItem('gigachain_username');
      localStorage.removeItem('giga_access_token');
      localStorage.removeItem('giga_refresh_token');
      localStorage.removeItem('giga_token_expires_at');
      localStorage.removeItem('supabase_user_id');
      try { sessionStorage.removeItem('giga_active_nav_tab'); } catch (e) { }

      // Sign out from Supabase (capped at 1.2s so slow network never blocks redirect)
      try {
        if (window.gigachainAuth && typeof window.gigachainAuth.signOut === 'function') {
          await Promise.race([
            window.gigachainAuth.signOut(),
            new Promise(resolve => setTimeout(resolve, 1200))
          ]);
        }
      } catch (e) { }

      setTimeout(() => {
        window.location.href = 'index.html';
      }, 650);
    });
  }
}

// ─── Supabase Balance Sync (saves to backend after each action) ───────────────
async function syncBalanceToSupabase(action = 'update', amount = 0) {
  try {
    const emailKey = currentUser.email
      ? currentUser.email.toLowerCase().replace(/[^a-z0-9]/g, '_')
      : (currentUser._emailKey || 'guest');

    let pendingSells = [];
    try {
      const savedSells = localStorage.getItem(`cv_sells_${emailKey}`);
      if (savedSells) pendingSells = JSON.parse(savedSells);
    } catch (e) { }

    let activities = [];
    try {
      const savedTxs = localStorage.getItem(`cv_txs_${emailKey}`);
      if (savedTxs) activities = JSON.parse(savedTxs);
    } catch (e) { }

    const res = await authFetch('/api/update-balance', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: localStorage.getItem('supabase_user_id') || currentUser.id,
        email: currentUser.email,
        username: currentUser.username,
        action,
        amount: amount || 0
      })
    });

    const data = await res.json().catch(() => ({}));
    if (data && data.success && data.usdt_balance !== undefined) {
      // 🔒 HARDENED: Overwrite local state with true server-authoritative balance
      currentUser.usdtBalance = parseFloat(data.usdt_balance);
      currentUser.gigaBalance = parseFloat(data.giga_balance || 0);
      currentUser.lifetimeProfit = parseFloat(data.lifetime_profit || 0);
      updateBalanceDisplays();
    }
  } catch (e) {
    console.warn('Balance sync skipped (offline or error):', e.message);
  }
}

// ─── Record Transaction to Supabase ─────────────────────────────────────────
async function recordTxToSupabase(type, amountUsdt, amountGiga, orderId, notes, txHash, asset) {
  try {
    const supabaseUserId = localStorage.getItem('supabase_user_id') || currentUser.id;
    if (!supabaseUserId && !currentUser.email) return;
    await authFetch('/api/record-transaction', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        user_id: supabaseUserId,
        email: currentUser.email,
        type,
        asset: asset || (type.includes('giga') ? 'GIGA' : 'USDT'),
        amount_usdt: amountUsdt || 0,
        amount_giga: amountGiga || 0,
        tx_hash: txHash || null,
        order_id: orderId || null,
        status: 'completed',
        notes: notes || null
      })
    });
  } catch (e) {
    console.warn('Transaction record skipped:', e.message);
  }
}

// ─── Calculate Total GIGA Bought by User (from sells history or balance) ───
function getUserTotalGigaBought() {
  try {
    const userEmail = currentUser.email ? currentUser.email.toLowerCase().replace(/[^a-z0-9]/g, '_') : (currentUser._emailKey || 'guest');
    const saved = localStorage.getItem(`cv_sells_${userEmail}`);
    let sellsCount = 0;
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) {
        sellsCount = parsed.reduce((sum, item) => sum + (parseFloat(item.amount) || 1), 0);
      }
    }
    return Math.max(currentUser.totalGigaBought || 0, sellsCount, currentUser.gigaBalance || 0);
  } catch (e) {
    return currentUser.totalGigaBought || currentUser.gigaBalance || 0;
  }
}

// ─── Calculate Total GIGA Sold by User (from completed sell queue or lifetime profit) ───
function getUserTotalGigaSold() {
  try {
    const userEmail = currentUser.email ? currentUser.email.toLowerCase().replace(/[^a-z0-9]/g, '_') : (currentUser._emailKey || 'guest');
    const saved = localStorage.getItem(`cv_sells_${userEmail}`);
    let completedCount = 0;
    if (saved) {
      const parsed = JSON.parse(saved);
      if (Array.isArray(parsed)) {
        completedCount = parsed.filter(item => item.status === 'Completed' || (item.matchedBuyers >= 3)).length;
      }
    }
    const profitBased = Math.floor((currentUser.lifetimeProfit || 0) / 50);
    return Math.max(currentUser.totalGigaSold || 0, completedCount, profitBased);
  } catch (e) {
    return currentUser.totalGigaSold || Math.floor((currentUser.lifetimeProfit || 0) / 50) || 0;
  }
}

function updateBalanceDisplays() {
  const gigaDisplay = document.getElementById('gigaBalanceDisplay');
  const gigaUsdDisplay = document.getElementById('gigaUsdDisplay');
  const usdtDisplay = document.getElementById('usdtBalanceDisplay');
  const usdtUsdDisplay = document.getElementById('usdtUsdDisplay');
  const totalUsdDisplay = document.getElementById('totalUsdBalance');
  const profitDisplay = document.getElementById('profitBalanceDisplay');
  const profitDisplaySell = document.getElementById('profitBalanceDisplaySellCard');
  const gigaSellDisplay = document.getElementById('gigaSellDisplay');
  const gigaSellUsdDisplay = document.getElementById('gigaSellUsdDisplay');

  // Total GIGA bought by the user
  const totalGigaBought = getUserTotalGigaBought();
  const gigaVal = totalGigaBought * GIGA_PRICE;
  const usdtVal = currentUser.usdtBalance;
  // Total Portfolio Balance strictly represents available withdrawable USDT cash fund
  const totalUsd = usdtVal;

  // Total GIGA sold by the user
  const totalGigaSold = getUserTotalGigaSold();
  const soldVal = totalGigaSold * 50.00;

  if (gigaDisplay) gigaDisplay.textContent = `${totalGigaBought} GIGA`;
  if (gigaUsdDisplay) gigaUsdDisplay.textContent = `$${gigaVal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (usdtDisplay) usdtDisplay.textContent = currentUser.usdtBalance.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (usdtUsdDisplay) usdtUsdDisplay.textContent = `$${usdtVal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (totalUsdDisplay) totalUsdDisplay.textContent = `$${totalUsd.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (profitDisplay) profitDisplay.textContent = `$${currentUser.lifetimeProfit.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (profitDisplaySell) profitDisplaySell.textContent = `$${currentUser.lifetimeProfit.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  if (gigaSellDisplay) gigaSellDisplay.textContent = `${totalGigaSold} GIGA`;
  if (gigaSellUsdDisplay) gigaSellUsdDisplay.textContent = `$${soldVal.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  // Update withdrawal modal options dynamically (Total Profit Fund)
  const withdrawAssetSelect = document.getElementById('withdrawAssetSelect');
  if (withdrawAssetSelect) {
    const usdtOpt = withdrawAssetSelect.querySelector('option[value="USDT"]');
    if (usdtOpt) {
      usdtOpt.textContent = `Total Profit (Available: ${(currentUser.lifetimeProfit || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} USDT)`;
    }
  }

  const profitWithdrawableDisplay = document.getElementById('profitWithdrawableDisplay');
  if (profitWithdrawableDisplay) {
    profitWithdrawableDisplay.textContent = `$${(currentUser.lifetimeProfit || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  }

  // Save updated balance to localStorage (user-specific key)
  localStorage.setItem('gigachain_current_user', JSON.stringify(currentUser));
  if (currentUser._emailKey) {
    localStorage.setItem(`cv_balance_${currentUser._emailKey}`, JSON.stringify({
      giga: currentUser.gigaBalance,
      usdt: currentUser.usdtBalance,
      profit: currentUser.lifetimeProfit
    }));
  }
}

/* --------------------------------------------------------------------------
   2. Deposit Modal & Actions
   -------------------------------------------------------------------------- */
function initDepositModal() {
  const modal = document.getElementById('depositModal');
  const openBtn = document.getElementById('openDepositBtn');
  const closeBtn = document.getElementById('closeDepositModal');
  const copyAddrBtn = document.getElementById('copyDepositAddrBtn');
  const addrInput = document.getElementById('depositAddressInput');
  const qrBox = document.getElementById('depositQRBox');
  const addrNote = document.getElementById('depositAddrNote');
  const assetSelect = document.getElementById('depositAssetSelect');
  const networkBadge = document.getElementById('depositNetworkBadge');

  // Network configuration metadata
  const NETWORK_META = {
    usdtbsc: { label: 'BEP20', name: 'USDT (BEP20 - BNB Smart Chain)', badgeClass: 'text-amber-700 bg-amber-50 border-amber-200' },
    usdttrc20: { label: 'TRC20', name: 'USDT (TRC20 - TRON)', badgeClass: 'text-emerald-700 bg-emerald-50 border-emerald-200' },
    sol: { label: 'SOL', name: 'SOL (Solana Network)', badgeClass: 'text-purple-700 bg-purple-50 border-purple-200' },
    btc: { label: 'BTC', name: 'BTC (Bitcoin Network)', badgeClass: 'text-orange-700 bg-orange-50 border-orange-200' },
    eth: { label: 'ETH', name: 'ETH (Ethereum - ERC20)', badgeClass: 'text-blue-700 bg-blue-50 border-blue-200' }
  };

  // Cache: addresses and payment IDs per currency for current user
  const addressesCache = {};
  const paymentsCache = {};
  let currentPaymentId = null;

  // Render QR Code
  function renderQRCode(address) {
    if (!qrBox) return;
    qrBox.innerHTML = '';
    try {
      new QRCode(qrBox, {
        text: address,
        width: 128,
        height: 128,
        colorDark: '#1e293b',
        colorLight: '#ffffff',
        correctLevel: QRCode.CorrectLevel.M
      });
    } catch (e) {
      qrBox.innerHTML = `<img src="https://api.qrserver.com/v1/create-qr-code/?size=128x128&data=${encodeURIComponent(address)}" class="w-full h-full rounded-lg" alt="QR Code">`;
    }
  }

  // Show Loading state inside QR box
  function showQRLoading(label) {
    if (!qrBox) return;
    qrBox.innerHTML = `
      <div class="flex flex-col items-center justify-center gap-2 p-2 text-center">
        <div class="w-8 h-8 border-2 border-amber-500 border-t-transparent rounded-full animate-spin"></div>
        <span class="text-[10px] text-slate-500 font-medium">Fetching ${label}...</span>
      </div>
    `;
  }

  // Update Network Badge and Notes
  function updateBadgeAndNote(currencyKey, address, isCached) {
    const meta = NETWORK_META[currencyKey] || NETWORK_META.usdtbsc;

    if (networkBadge) {
      networkBadge.textContent = meta.label;
      networkBadge.className = `ml-1 text-[10px] font-semibold border px-1.5 py-0.5 rounded-full ${meta.badgeClass}`;
    }

    if (addrInput) {
      addrInput.value = address;
    }

    if (addrNote) {
      addrNote.textContent = '';
      addrNote.className = 'hidden';
      addrNote.style.display = 'none';
    }
  }

  // Fetch or retrieve permanent deposit address for selected currency
  async function loadDepositAddress(currency = 'usdtbsc') {
    const curKey = (currency || 'usdtbsc').toLowerCase();
    const meta = NETWORK_META[curKey] || NETWORK_META.usdtbsc;

    // 1. If in-memory cache exists with payment ID
    if (addressesCache[curKey] && paymentsCache[curKey]) {
      currentPaymentId = paymentsCache[curKey];
      updateBadgeAndNote(curKey, addressesCache[curKey], true);
      renderQRCode(addressesCache[curKey]);
      return;
    }

    // 2. Check localStorage cache (ignore old fake addresses starting with 0x748b97c0)
    const user = currentUser;
    const localKey = user && user.id ? `gigachain_dep_${user.id}_${curKey}` : null;
    if (localKey) {
      const savedAddr = localStorage.getItem(localKey);
      const savedPid = localStorage.getItem(localKey + '_pid');
      const isAlreadyConfirmed = localStorage.getItem(localKey + '_confirmed') === '1';
      if (savedAddr && !savedAddr.startsWith('0x748b97c0') && savedPid) {
        addressesCache[curKey] = savedAddr;
        if (!isAlreadyConfirmed) {
          // Only set active payment if not already confirmed
          paymentsCache[curKey] = savedPid;
          currentPaymentId = savedPid;
        } else {
          // Payment was already credited — do NOT set currentPaymentId to prevent re-polling
          currentPaymentId = null;
          delete paymentsCache[curKey];
        }
        updateBadgeAndNote(curKey, savedAddr, true);
        renderQRCode(savedAddr);
        return;
      } else if (!isAlreadyConfirmed) {
        localStorage.removeItem(localKey);
        localStorage.removeItem(localKey + '_pid');
      }
    }

    // 3. Show loading UI
    showQRLoading(meta.label);
    if (addrInput) addrInput.value = '';
    if (addrInput) addrInput.placeholder = `Generating your ${meta.label} address...`;
    if (addrNote) {
      addrNote.className = 'hidden';
      addrNote.style.display = 'none';
    }

    try {
      if (!user || !user.id) {
        showToast('Please log in to get your deposit address.', 'error');
        return;
      }

      const response = await authFetch('/api/get-deposit-address', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_id: user.id,
          email: user.email,
          currency: curKey
        })
      });

      const data = await response.json();

      if (data.success && data.address) {
        addressesCache[curKey] = data.address;
        if (data.payment_id) {
          paymentsCache[curKey] = data.payment_id;
          currentPaymentId = data.payment_id;
          if (localKey) localStorage.setItem(localKey + '_pid', data.payment_id);
          // New payment assigned — start interval if modal is open
          if (modal && !modal.classList.contains('hidden') && !depositCheckInterval) {
            depositCheckInterval = setInterval(runBackgroundDepositCheck, 10000);
          }
        }
        if (localKey) localStorage.setItem(localKey, data.address);

        updateBadgeAndNote(curKey, data.address, data.cached);
        renderQRCode(data.address);
      } else {
        console.error('Failed to get deposit address:', data);
        showToast(`Could not generate ${meta.label} address. Please try again.`, 'error');
      }
    } catch (err) {
      console.error('Deposit address fetch error:', err);
      showToast('Network error fetching deposit address. Please try again.', 'error');
    }
  }

  // Network Select Dropdown change listener
  if (assetSelect) {
    assetSelect.addEventListener('change', (e) => {
      loadDepositAddress(e.target.value);
    });
  }

  let depositCheckInterval = null;

  function openDeposit() {
    if (modal) {
      modal.classList.remove('hidden');
      modal.classList.add('flex');
      // Set to selected or default to BEP20
      const currentCur = assetSelect ? assetSelect.value : 'usdtbsc';
      loadDepositAddress(currentCur);

      // Only start polling interval if there's an active (unconfirmed) payment
      if (!depositCheckInterval && currentPaymentId) {
        depositCheckInterval = setInterval(runBackgroundDepositCheck, 10000);
      }
    }
  }

  function closeDeposit() {
    if (modal) {
      modal.classList.add('hidden');
      modal.classList.remove('flex');
    }
    if (depositCheckInterval) {
      clearInterval(depositCheckInterval);
      depositCheckInterval = null;
    }
  }

  if (openBtn) openBtn.addEventListener('click', openDeposit);
  if (closeBtn) closeBtn.addEventListener('click', closeDeposit);

  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeDeposit();
    });
  }

  if (copyAddrBtn && addrInput) {
    copyAddrBtn.addEventListener('click', () => {
      if (!addrInput.value || addrInput.value === '') {
        showToast('Address not loaded yet. Please wait...', 'error');
        return;
      }
      navigator.clipboard.writeText(addrInput.value).then(() => {
        showToast('Deposit address copied to clipboard! 📋', 'success');
      });
    });
  }

  // Show Deposit Successful Centered Modal with Logo, Amount & Trx Hash
  function showDepositSuccessModal({ amount, networkName, txHash }) {
    const modal = document.getElementById('depositSuccessModal');
    if (!modal) return;
    const amtDisplay = document.getElementById('depSuccessAmountDisplay');
    const netDisplay = document.getElementById('depSuccessNetworkDisplay');
    const hashDisplay = document.getElementById('depSuccessTxHashDisplay');
    const copyBtn = document.getElementById('copyDepTxHashBtn');
    const closeBtn = document.getElementById('closeDepSuccessBtn');

    if (amtDisplay) amtDisplay.textContent = `+$${amount.toFixed(2)} USDT`;
    if (netDisplay) netDisplay.textContent = networkName || 'USDT (BEP20 - BNB Smart Chain)';
    if (hashDisplay) hashDisplay.textContent = txHash || generateTxHash();

    modal.classList.remove('hidden');
    modal.classList.add('flex');

    if (copyBtn && hashDisplay) {
      copyBtn.onclick = () => {
        const text = hashDisplay.textContent.trim();
        navigator.clipboard.writeText(text).then(() => {
          copyBtn.innerHTML = '<span class="text-emerald-600 font-bold">Copied! ✓</span>';
          setTimeout(() => {
            copyBtn.innerHTML = `<span>Copy</span><svg class="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z" /></svg>`;
          }, 2000);
        });
      };
    }

    function hideModal() {
      modal.classList.add('hidden');
      modal.classList.remove('flex');
    }

    if (closeBtn) closeBtn.onclick = hideModal;
    modal.onclick = (e) => {
      if (e.target === modal) hideModal();
    };
  }

  // Confirm / Credit Deposit Button (Real On-Chain Verification with NOWPayments)
  const confirmDepositBtn = document.getElementById('confirmDepositBtn');
  if (confirmDepositBtn) {
    confirmDepositBtn.addEventListener('click', async () => {
      confirmDepositBtn.disabled = true;
      const origHtml = confirmDepositBtn.innerHTML;
      confirmDepositBtn.innerHTML = `
        <div class="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin"></div>
        <span>Scanning Blockchain for Transfer...</span>
      `;

      const curKey = assetSelect ? assetSelect.value : 'usdtbsc';
      const meta = NETWORK_META[curKey] || NETWORK_META.usdtbsc;
      const pId = currentPaymentId || paymentsCache[curKey];
      const addr = (addrInput && addrInput.value) ? addrInput.value : (addressesCache[curKey] || '0x9Ca60E989A9E8ce08dCFEfcC108A952cEe4f517b');

      try {
        const res = await authFetch('/api/check-deposit-status', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            payment_id: pId || null,
            address: addr,
            user_id: currentUser ? currentUser.id : null,
            email: currentUser ? currentUser.email : null
          })
        });

        const data = await res.json().catch(() => ({}));

        if (data.success && data.confirmed && !data.already_credited) {
          // Real on-chain crypto payment received & confirmed!
          const creditedAmt = parseFloat(data.amount || 0);
          if (creditedAmt <= 0) return;
          const txKey = 'cv_dep_credited_' + (data.tx_hash || 'tx_' + creditedAmt);

          if (!localStorage.getItem(txKey)) {
            localStorage.setItem(txKey, '1');
            if (data.new_balance !== undefined) {
              currentUser.usdtBalance = parseFloat(data.new_balance);
            } else {
              currentUser.usdtBalance = (currentUser.usdtBalance || 0) + creditedAmt;
            }
            updateBalanceDisplays();

            // Clear current payment tracking so it can never be checked again
            currentPaymentId = null;
            if (paymentsCache) delete paymentsCache[curKey];
            const localKey = currentUser ? `gigachain_dep_${currentUser.id}_${curKey}` : null;
            if (localKey) {
              localStorage.removeItem(localKey + '_pid');
              localStorage.setItem(localKey + '_confirmed', '1'); // Mark as confirmed — prevents re-polling
            }
            if (depositCheckInterval) {
              clearInterval(depositCheckInterval);
              depositCheckInterval = null;
            }

            // Add to user activity & transaction history
            logUserActivity({
              type: 'Deposit',
              asset: `USDT (${meta.label || 'BEP20'})`,
              amount: `+$${creditedAmt.toFixed(2)} USDT`,
              rawAmount: creditedAmt,
              txHash: data.tx_hash || generateTxHash(),
              status: 'Completed',
              notes: `On-chain deposit via ${meta.name || 'BEP20'} (Status: Confirmed)`,
              skipServerRecord: true
            });
            syncBalanceToSupabase('deposit_confirmed');

            // Close modal & open centered Deposit Successful modal ONLY when newly confirmed
            closeDeposit();
            showDepositSuccessModal({
              amount: creditedAmt,
              networkName: meta.name || 'USDT (BEP20 - BNB Smart Chain)',
              txHash: data.tx_hash
            });
            showToast(`🎉 Deposit of $${creditedAmt.toFixed(2)} USDT Confirmed! Credited to Vault!`, 'success');
          } else {
            showToast('This deposit transaction has already been credited to your vault balance.', 'info');
          }
        } else if (data.already_credited) {
          // Server says already credited — make sure UI balance is correct from server
          if (data.new_balance !== undefined) {
            currentUser.usdtBalance = parseFloat(data.new_balance);
            updateBalanceDisplays();
          }
          // Mark locally as confirmed to prevent future re-polling
          currentPaymentId = null;
          if (paymentsCache) delete paymentsCache[curKey];
          const localKey2 = currentUser ? `gigachain_dep_${currentUser.id}_${curKey}` : null;
          if (localKey2) {
            localStorage.removeItem(localKey2 + '_pid');
            localStorage.setItem(localKey2 + '_confirmed', '1');
          }
          if (depositCheckInterval) {
            clearInterval(depositCheckInterval);
            depositCheckInterval = null;
          }
          showToast('This deposit has already been processed and credited to your vault.', 'info');
        } else {
          // Transaction still waiting on blockchain
          showToast('⏳ Waiting for transfer. No incoming transfer detected yet on this address. If you just sent crypto from your wallet, please wait 1-2 minutes for network confirmation and click again.', 'info');
        }

      } catch (err) {
        console.error('Check deposit error:', err);
        showToast('Network error while checking blockchain status. Please try again.', 'error');
      } finally {
        confirmDepositBtn.disabled = false;
        confirmDepositBtn.innerHTML = origHtml;
      }
    });
  }

  // Background Auto-Listener: ONLY polls when deposit modal is actively open AND an active payment exists
  function runBackgroundDepositCheck() {
    if (!modal || modal.classList.contains('hidden')) {
      if (depositCheckInterval) {
        clearInterval(depositCheckInterval);
        depositCheckInterval = null;
      }
      return;
    }

    const curKey = assetSelect ? assetSelect.value : 'usdtbsc';
    const meta = NETWORK_META[curKey] || NETWORK_META.usdtbsc;
    const pId = currentPaymentId || paymentsCache[curKey];
    const addr = (addrInput && addrInput.value) ? addrInput.value : addressesCache[curKey];

    if (!pId) return;

    authFetch('/api/check-deposit-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        payment_id: pId,
        address: addr,
        user_id: currentUser ? currentUser.id : null,
        email: currentUser ? currentUser.email : null
      })
    })
      .then(r => r.json())
      .then(data => {
        if (data && data.success && data.confirmed && !data.already_credited) {
          const creditedAmt = parseFloat(data.amount || 0);
          if (creditedAmt <= 0) return;
          const txKey = 'cv_dep_credited_' + (data.tx_hash || 'tx_' + creditedAmt);

          if (!localStorage.getItem(txKey)) {
            localStorage.setItem(txKey, '1');
            if (data.new_balance !== undefined) {
              currentUser.usdtBalance = parseFloat(data.new_balance);
            } else {
              currentUser.usdtBalance = (currentUser.usdtBalance || 0) + creditedAmt;
            }
            updateBalanceDisplays();

            // Clear current payment tracking
            currentPaymentId = null;
            if (paymentsCache) delete paymentsCache[curKey];
            const localKey = currentUser ? `gigachain_dep_${currentUser.id}_${curKey}` : null;
            if (localKey) {
              localStorage.removeItem(localKey + '_pid');
              localStorage.setItem(localKey + '_confirmed', '1'); // Mark confirmed
            }
            if (depositCheckInterval) {
              clearInterval(depositCheckInterval);
              depositCheckInterval = null;
            }

            logUserActivity({
              type: 'Deposit',
              asset: `USDT (${meta.label || 'BEP20'})`,
              amount: `+$${creditedAmt.toFixed(2)} USDT`,
              rawAmount: creditedAmt,
              txHash: data.tx_hash || generateTxHash(),
              status: 'Completed',
              notes: `On-chain deposit verified & credited automatically`,
              skipServerRecord: true
            });
            syncBalanceToSupabase('deposit_confirmed');

            closeDeposit();
            showDepositSuccessModal({
              amount: creditedAmt,
              networkName: meta.name || 'USDT (BEP20 - BNB Smart Chain)',
              txHash: data.tx_hash
            });
            showToast(`🎉 Deposit of $${creditedAmt.toFixed(2)} USDT Received and Credited to Vault!`, 'success');
          }
        } else if (data && data.already_credited) {
          // Server says already credited — stop polling, mark confirmed locally
          currentPaymentId = null;
          if (paymentsCache) delete paymentsCache[curKey];
          const localKey = currentUser ? `gigachain_dep_${currentUser.id}_${curKey}` : null;
          if (localKey) {
            localStorage.removeItem(localKey + '_pid');
            localStorage.setItem(localKey + '_confirmed', '1');
          }
          if (depositCheckInterval) {
            clearInterval(depositCheckInterval);
            depositCheckInterval = null;
          }
        }
      })
      .catch(() => { });
  }
}

/* --------------------------------------------------------------------------
   3. Withdrawal Modal & Actions (6% Service Charge & Email OTP Verification)
   -------------------------------------------------------------------------- */
function initWithdrawModal() {
  const modal = document.getElementById('withdrawModal');
  const openBtn = document.getElementById('openWithdrawBtn');
  const closeBtn = document.getElementById('closeWithdrawModal');
  const form = document.getElementById('withdrawForm');
  const assetSelect = document.getElementById('withdrawAssetSelect');
  const amountInput = document.getElementById('withdrawAmountInput');
  const maxBtn = document.getElementById('withdrawMaxBtn');
  const symbolLabel = document.getElementById('withdrawSymbolLabel');
  const feeDisplay = document.getElementById('withdrawFeeDisplay');
  const receiveDisplay = document.getElementById('withdrawReceiveDisplay');
  const emailInput = document.getElementById('withdrawEmailInput');
  const getOtpBtn = document.getElementById('withdrawGetOtpBtn');
  const otpContainer = document.getElementById('withdrawOtpContainer');
  const otpInput = document.getElementById('withdrawOtpInput');
  const otpTimer = document.getElementById('withdrawOtpTimer');
  const submitBtn = document.getElementById('submitWithdrawBtn');

  let otpCountdownInterval = null;

  function openWithdraw() {
    if (modal) {
      modal.classList.remove('hidden');
      modal.classList.add('flex');
    }
    // Pre-fill user's email if available
    if (emailInput && (!emailInput.value || emailInput.value.includes('crypto.member'))) {
      emailInput.value = currentUser.email || '';
    }
    calculateReceive();
  }

  function closeWithdraw() {
    if (modal) {
      modal.classList.add('hidden');
      modal.classList.remove('flex');
    }
  }

  if (openBtn) openBtn.addEventListener('click', openWithdraw);
  if (closeBtn) closeBtn.addEventListener('click', closeWithdraw);

  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeWithdraw();
    });
  }

  // 6% Service Charge Calculation
  function calculateReceive() {
    const asset = assetSelect ? assetSelect.value : 'USDT';
    const amount = parseFloat(amountInput ? amountInput.value : 0) || 0;
    const feeRate = 0.06; // 6% Service Charge
    const fee = amount * feeRate;
    const receive = Math.max(0, amount - fee);

    if (feeDisplay) {
      feeDisplay.textContent = `${fee.toFixed(2)} ${asset}`;
    }
    if (receiveDisplay) {
      receiveDisplay.textContent = `${receive.toFixed(2)} ${asset}`;
    }
    return { fee, receive };
  }

  if (assetSelect) {
    assetSelect.addEventListener('change', () => {
      const asset = assetSelect.value;
      if (symbolLabel) symbolLabel.textContent = asset;
      calculateReceive();
    });
  }

  if (amountInput) {
    amountInput.addEventListener('input', calculateReceive);
  }

  if (maxBtn && amountInput) {
    maxBtn.addEventListener('click', () => {
      const maxAvailable = currentUser.lifetimeProfit || 0;
      amountInput.value = maxAvailable.toFixed(2);
      calculateReceive();
    });
  }

  // Allow clicking WITHDRAW badge on Card 3 (Total Profit) to open withdrawal modal
  const profitBadge = document.getElementById('profitWithdrawBadge');
  if (profitBadge) {
    profitBadge.addEventListener('click', openWithdraw);
  }

  // Format MM:SS for OTP countdown
  function formatMinutes(sec) {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}:${s < 10 ? '0' : ''}${s}`;
  }

  // GET OTP BUTTON CLICK HANDLER
  if (getOtpBtn) {
    getOtpBtn.addEventListener('click', async () => {
      const email = emailInput ? emailInput.value.trim().toLowerCase() : '';
      if (!email || !email.includes('@') || !email.includes('.')) {
        showToast('Please enter a valid email address to receive OTP.', 'error');
        if (emailInput) emailInput.focus();
        return;
      }

      const asset = assetSelect ? assetSelect.value : 'USDT';
      const amount = parseFloat(amountInput ? amountInput.value : 0) || 0;
      const maxAvailable = currentUser.lifetimeProfit || 0;

      if (amount <= 0) {
        showToast('Please enter a valid withdrawal amount first.', 'error');
        if (amountInput) amountInput.focus();
        return;
      }

      if (amount < 50) {
        showToast('Minimum withdrawal amount is $50 USDT.', 'error');
        if (amountInput) amountInput.focus();
        return;
      }

      if (amount > maxAvailable) {
        showToast(`Insufficient profit balance! You can only withdraw from Total Profit. Available: $${maxAvailable.toFixed(2)} USDT`, 'error');
        return;
      }

      const origBtnContent = getOtpBtn.innerHTML;
      getOtpBtn.disabled = true;
      getOtpBtn.classList.add('opacity-70', 'cursor-not-allowed');
      getOtpBtn.innerHTML = `
        <svg class="animate-spin -ml-0.5 mr-1 h-3 w-3 text-amber-500 inline-block" fill="none" viewBox="0 0 24 24">
          <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
          <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path>
        </svg>
        <span>Sending...</span>
      `;

      try {
        const response = await authFetch('/api/send-otp', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: email, type: 'withdrawal' })
        });

        const data = await response.json();

        if (data.success) {
          window.chainvioraWithdrawOtpToken = data.token;
          window.chainvioraWithdrawOtpEmail = email;

          // Open OTP Box dynamically
          if (otpContainer) {
            otpContainer.classList.remove('hidden');
          }
          if (otpInput) {
            otpInput.value = '';
            otpInput.focus();
          }

          showToast(`Security code sent to ${email}! Check your inbox ✉️`, 'success');

          // 3-Minute (180s) Timer Countdown
          let timeLeft = 180;
          if (otpCountdownInterval) clearInterval(otpCountdownInterval);
          getOtpBtn.innerHTML = `<span>Sent ✓</span>`;

          if (otpTimer) {
            otpTimer.innerHTML = `<span class="text-[11px] text-amber-700 font-mono font-bold">Resend in ${formatMinutes(timeLeft)}</span>`;
          }

          otpCountdownInterval = setInterval(() => {
            timeLeft--;
            if (otpTimer) {
              otpTimer.innerHTML = `<span class="text-[11px] text-amber-700 font-mono font-bold">Resend in ${formatMinutes(timeLeft)}</span>`;
            }

            if (timeLeft <= 0) {
              clearInterval(otpCountdownInterval);
              getOtpBtn.disabled = false;
              getOtpBtn.classList.remove('opacity-70', 'cursor-not-allowed');
              getOtpBtn.innerHTML = `<span>Resend OTP ↺</span>`;
            }
          }, 1000);

        } else {
          getOtpBtn.disabled = false;
          getOtpBtn.classList.remove('opacity-70', 'cursor-not-allowed');
          getOtpBtn.innerHTML = origBtnContent;
          showToast(data.message || 'Could not send verification email.', 'error');
        }
      } catch (err) {
        console.error('Withdrawal OTP fetch error:', err);
        getOtpBtn.disabled = false;
        getOtpBtn.classList.remove('opacity-70', 'cursor-not-allowed');
        getOtpBtn.innerHTML = origBtnContent;
        showToast('Error connecting to OTP verification server.', 'error');
      }
    });
  }

  // HANDLE WITHDRAWAL FORM SUBMIT (WITH OTP VERIFICATION)
  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();

      const asset = assetSelect ? assetSelect.value : 'USDT';
      const amount = parseFloat(amountInput ? amountInput.value : 0) || 0;
      const destInput = document.getElementById('withdrawDestinationInput');
      const destination = destInput ? destInput.value.trim() : '';
      const email = emailInput ? emailInput.value.trim().toLowerCase() : '';
      const enteredOtp = otpInput ? otpInput.value.trim() : '';

      const maxAvailable = currentUser.lifetimeProfit || 0;

      if (amount <= 0) {
        showToast('Please enter a valid withdrawal amount.', 'error');
        return;
      }

      if (amount < 50) {
        showToast('Minimum withdrawal amount is $50 USDT.', 'error');
        if (amountInput) amountInput.focus();
        return;
      }

      if (amount > maxAvailable) {
        showToast(`Insufficient profit balance! You can only withdraw from Total Profit. Max available: $${maxAvailable.toFixed(2)}`, 'error');
        return;
      }

      if (!destination || destination.length < 10) {
        showToast('Please enter a valid destination wallet address.', 'error');
        return;
      }

      // Check OTP step
      if (!window.chainvioraWithdrawOtpToken) {
        showToast('Please click "Get OTP" first to receive your security verification code.', 'error');
        if (getOtpBtn) getOtpBtn.focus();
        return;
      }

      if (!enteredOtp || enteredOtp.length !== 6) {
        showToast('Please enter the 6-digit OTP code sent to your email.', 'error');
        if (otpInput) otpInput.focus();
        return;
      }

      // Submit button loading state
      const origSubmitText = submitBtn ? submitBtn.innerHTML : 'Confirm & Withdraw Funds';
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.classList.add('opacity-70', 'cursor-not-allowed');
        submitBtn.innerHTML = `
          <svg class="animate-spin -ml-0.5 mr-2 h-4 w-4 text-white inline-block" fill="none" viewBox="0 0 24 24">
            <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"></circle>
            <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8H4z"></path>
          </svg>
          <span>Verifying OTP & Processing...</span>
        `;
      }

      try {
        // Server-Authoritative OTP-Verified Withdrawal (verifies JWT + HMAC token + atomic profit lock + single-use replay guard)
        const wRes = await authFetch('/api/update-balance', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            user_id: localStorage.getItem('supabase_user_id') || currentUser.id,
            email: window.chainvioraWithdrawOtpEmail || currentUser.email || email,
            username: currentUser.username,
            action: 'withdrawal',
            amount: amount,
            destination: destination,
            asset: asset,
            otp: enteredOtp,
            otp_token: window.chainvioraWithdrawOtpToken
          })
        });

        const wData = await wRes.json().catch(() => ({}));
        if (!wRes.ok || !wData.success) {
          if (submitBtn) {
            submitBtn.disabled = false;
            submitBtn.classList.remove('opacity-70', 'cursor-not-allowed');
            submitBtn.innerHTML = origSubmitText;
          }
          showToast((wData && (wData.error || wData.message)) || 'Withdrawal verification failed. Please check OTP & profit balance.', 'error');
          if (otpInput) otpInput.focus();
          return;
        }

        // Server confirmed & persisted withdrawal! Update local UI state cleanly
        const { fee, receive } = calculateReceive();
        currentUser.lifetimeProfit = wData.lifetime_profit !== undefined
          ? parseFloat(wData.lifetime_profit)
          : Math.max(0, (currentUser.lifetimeProfit || 0) - amount);
        updateBalanceDisplays();

        const serverAct = wData.withdrawal || {};
        logUserActivity({
          id: serverAct.id,
          type: 'Withdrawal',
          asset: serverAct.asset || `${asset} (-6% Fee)`,
          amount: serverAct.amount || `-${amount.toFixed(2)} ${asset}`,
          rawAmount: amount,
          txHash: serverAct.txHash || generateTxHash(),
          status: 'Pending',
          notes: serverAct.notes || `Address: ${destination} | Net: ${receive.toFixed(2)} ${asset} | Fee: ${fee.toFixed(2)} ${asset}`,
          skipServerRecord: true
        });

        closeWithdraw();
        showToast(`Withdrawal of ${amount.toFixed(2)} ${asset} successfully submitted! (Received: ${receive.toFixed(2)} ${asset} after 6% fee) 🚀`, 'success');

        // Reset Form & OTP state
        form.reset();
        window.chainvioraWithdrawOtpToken = null;
        window.chainvioraWithdrawOtpEmail = null;
        if (otpCountdownInterval) clearInterval(otpCountdownInterval);
        if (otpContainer) otpContainer.classList.add('hidden');
        if (otpInput) otpInput.value = '';
        if (getOtpBtn) {
          getOtpBtn.disabled = false;
          getOtpBtn.classList.remove('opacity-70', 'cursor-not-allowed');
          getOtpBtn.innerHTML = `<span>Get OTP</span>`;
        }
        calculateReceive();

        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.classList.remove('opacity-70', 'cursor-not-allowed');
          submitBtn.innerHTML = origSubmitText;
        }

      } catch (err) {
        console.error('Withdrawal processing error:', err);
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.classList.remove('opacity-70', 'cursor-not-allowed');
          submitBtn.innerHTML = origSubmitText;
        }
        showToast('Error verifying OTP: ' + err.message, 'error');
      }
    });
  }
}

/* --------------------------------------------------------------------------
   4. User Activity & Transaction History System (Per-User Isolated & Synced)
   -------------------------------------------------------------------------- */
function generateTxHash() {
  const chars = '0123456789abcdef';
  let hash = '0x';
  for (let i = 0; i < 64; i++) {
    hash += chars[Math.floor(Math.random() * chars.length)];
  }
  return hash;
}

function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getUserTxStorageKey() {
  const emailKey = currentUser.email
    ? currentUser.email.toLowerCase().replace(/[^a-z0-9]/g, '_')
    : (currentUser._emailKey || 'guest');
  return `cv_txs_${emailKey}`;
}

function getUserTransactions() {
  try {
    const raw = localStorage.getItem(getUserTxStorageKey());
    if (!raw) return [];
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr : [];
  } catch (e) {
    return [];
  }
}

function saveUserTransactions(txs) {
  try {
    if (!Array.isArray(txs)) return;
    localStorage.setItem(getUserTxStorageKey(), JSON.stringify(txs.slice(0, 100)));
  } catch (e) {
    console.warn('Failed to save transactions to localStorage:', e);
  }
}

function formatTxDateTime(d) {
  const dt = d ? (d instanceof Date ? d : new Date(d)) : new Date();
  if (isNaN(dt.getTime())) return 'Recent';
  return dt.toLocaleString('en-US', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function getTxBadgeConfig(type) {
  const norm = (type || '').toLowerCase();
  if (norm.includes('deposit')) {
    return {
      className: 'bg-emerald-50 text-emerald-700 border-emerald-200',
      icon: `<svg class="w-3.5 h-3.5 text-emerald-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M19 14l-7 7m0 0l-7-7m7 7V3"/></svg>`
    };
  }
  if (norm.includes('buy')) {
    return {
      className: 'bg-blue-50 text-blue-700 border-blue-200',
      icon: `<svg class="w-3.5 h-3.5 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.2" d="M16 11V7a4 4 0 00-8 0v4M5 9h14l1 12H4L5 9z"/></svg>`
    };
  }
  if (norm.includes('sell') || norm.includes('profit')) {
    return {
      className: 'bg-purple-50 text-purple-700 border-purple-200',
      icon: `<svg class="w-3.5 h-3.5 text-purple-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.2" d="M13 7h8m0 0v8m0-8l-8 8-4-4-6 6"/></svg>`
    };
  }
  if (norm.includes('withdraw')) {
    return {
      className: 'bg-rose-50 text-rose-700 border-rose-200',
      icon: `<svg class="w-3.5 h-3.5 text-rose-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2.5" d="M5 10l7-7m0 0l7 7m-7-7v18"/></svg>`
    };
  }
  if (norm.includes('referral') || norm.includes('bonus')) {
    return {
      className: 'bg-amber-50 text-amber-700 border-amber-200',
      icon: `<svg class="w-3.5 h-3.5 text-amber-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v13m0-13V6a2 2 0 112 2h-2zm0 0V5.5A2.5 2.5 0 109.5 8H12zm-7 4h14M5 12a2 2 0 110-4h14a2 2 0 110 4M5 12v7a2 2 0 002 2h10a2 2 0 002-2v-7"/></svg>`
    };
  }
  return {
    className: 'bg-slate-50 text-slate-700 border-slate-200',
    icon: `<svg class="w-3.5 h-3.5 text-slate-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9" stroke-width="2"/></svg>`
  };
}

function getTxStatusBadgeClass(status) {
  const norm = (status || 'completed').toLowerCase();
  if (norm === 'completed' || norm === 'confirmed') {
    return 'bg-emerald-100 text-emerald-800 border border-emerald-200';
  }
  if (norm === 'pending' || norm === 'processing') {
    return 'bg-amber-100 text-amber-800 border border-amber-200';
  }
  if (norm === 'failed' || norm === 'rejected') {
    return 'bg-rose-100 text-rose-800 border border-rose-200';
  }
  return 'bg-slate-100 text-slate-700 border border-slate-200';
}

function logUserActivity(item) {
  if (!item) return;
  const txs = getUserTransactions();

  const formattedTime = item.time || formatTxDateTime(item.isoTime || new Date());
  const isoTime = item.isoTime || new Date().toISOString();
  const txHash = item.txHash || generateTxHash();

  const newTx = {
    id: item.id || ('act_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6)),
    type: item.type || 'Activity',
    asset: item.asset || 'USDT',
    amount: String(item.amount || '$0.00'),
    rawAmount: item.rawAmount || 0,
    txHash: txHash,
    time: formattedTime,
    isoTime: isoTime,
    status: item.status || 'Completed',
    notes: item.notes || '',
    orderId: item.orderId || null
  };

  // Avoid duplicate records if hash or orderId already matches
  const duplicate = txs.some(t =>
    (t.txHash && t.txHash === newTx.txHash) ||
    (newTx.orderId && t.orderId === newTx.orderId && t.type === newTx.type)
  );

  if (!duplicate) {
    txs.unshift(newTx);
    saveUserTransactions(txs);
    currentTxPage = 1;
  }

  // Sync to backend database (skip if server endpoint already recorded the transaction)
  if (!item.skipServerRecord) {
    const dbType = newTx.type.toLowerCase().replace(/\s+/g, '_');
    recordTxToSupabase(
      dbType,
      newTx.rawAmount || parseFloat((newTx.amount + '').replace(/[^0-9.-]/g, '')) || 0,
      newTx.asset.includes('GIGA') ? 1 : 0,
      newTx.orderId,
      `[${newTx.asset}] ${newTx.notes || newTx.type} (Tx: ${newTx.txHash.slice(0, 10)}...)`,
      newTx.txHash,
      newTx.asset
    );
  }

  // Re-render table immediately
  renderUserTransactionsTable();
}

// Backward-compatible wrapper for any code calling addTransactionRow
function addTransactionRow(type, asset, amount, txHash, time, status) {
  logUserActivity({
    type,
    asset,
    amount,
    txHash: txHash || generateTxHash(),
    time: time && time !== 'Just now' ? time : formatTxDateTime(new Date()),
    status: status || 'Completed'
  });
}

function extractApprovedAtFromNotes(notes) {
  if (!notes) return null;
  const match = String(notes).match(/ApprovedAt:\s*([^\s|]+)/i);
  return match ? match[1] : null;
}

function updateWithdrawalStatusBadges(txs) {
  const pendingEl = document.getElementById('withdrawalPendingBadge');
  const pendingTxt = document.getElementById('withdrawalPendingText');
  const completeEl = document.getElementById('withdrawalCompleteBadge');
  const completeTxt = document.getElementById('withdrawalCompleteText');
  if (!pendingEl && !completeEl) return;

  const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
  const now = Date.now();

  const withdrawals = (Array.isArray(txs) ? txs : []).filter(
    t => t && t.type && t.type.toLowerCase().includes('withdraw')
  );

  const pendingCount = withdrawals.filter(
    w => String(w.status || '').trim().toLowerCase() === 'pending'
  ).length;

  const recentCompleteCount = withdrawals.filter(w => {
    const st = String(w.status || '').trim().toLowerCase();
    if (st !== 'completed' && st !== 'approved') return false;
    const completedStr = w.completedAt || extractApprovedAtFromNotes(w.notes) || w.isoTime;
    if (!completedStr) return false;
    const completedMs = new Date(completedStr).getTime();
    if (isNaN(completedMs)) return false;
    const ageMs = now - completedMs;
    return ageMs >= -60000 && ageMs < TWENTY_FOUR_HOURS_MS;
  }).length;

  if (pendingEl) {
    if (pendingCount > 0) {
      if (pendingTxt) pendingTxt.textContent = `${pendingCount} Withdrawal Pending`;
      pendingEl.classList.remove('hidden');
      pendingEl.classList.add('inline-flex');
    } else {
      pendingEl.classList.add('hidden');
      pendingEl.classList.remove('inline-flex');
    }
  }

  if (completeEl) {
    if (recentCompleteCount > 0) {
      if (completeTxt) completeTxt.textContent = `${recentCompleteCount} Withdrawal Complete`;
      completeEl.classList.remove('hidden');
      completeEl.classList.add('inline-flex');
    } else {
      completeEl.classList.add('hidden');
      completeEl.classList.remove('inline-flex');
    }
  }
}

const TX_PER_PAGE = 6;
let currentTxPage = 1;

window.goToTxPage = function (page) {
  currentTxPage = Math.max(1, parseInt(page, 10) || 1);
  renderUserTransactionsTable();
};

window.changeTxPage = function (delta) {
  currentTxPage = Math.max(1, currentTxPage + (parseInt(delta, 10) || 0));
  renderUserTransactionsTable();
};

function renderTxPagination(totalItems, totalPages) {
  const bar = document.getElementById('txPaginationBar');
  const infoEl = document.getElementById('txPageInfo');
  const prevBtn = document.getElementById('txPrevPageBtn');
  const nextBtn = document.getElementById('txNextPageBtn');
  const numsEl = document.getElementById('txPageNumbers');
  if (!bar) return;

  if (totalPages <= 1) {
    bar.classList.add('hidden');
    bar.classList.remove('flex');
    return;
  }

  bar.classList.remove('hidden');
  bar.classList.add('flex');

  const startNum = (currentTxPage - 1) * TX_PER_PAGE + 1;
  const endNum = Math.min(currentTxPage * TX_PER_PAGE, totalItems);
  if (infoEl) {
    infoEl.textContent = `Showing ${startNum}–${endNum} of ${totalItems} • Page ${currentTxPage}/${totalPages}`;
  }
  if (prevBtn) prevBtn.disabled = currentTxPage <= 1;
  if (nextBtn) nextBtn.disabled = currentTxPage >= totalPages;

  if (numsEl) {
    const pages = [];
    for (let p = 1; p <= totalPages; p++) {
      if (p === 1 || p === totalPages || Math.abs(p - currentTxPage) <= 1) {
        pages.push(p);
      } else if (pages[pages.length - 1] !== '...') {
        pages.push('...');
      }
    }
    numsEl.innerHTML = pages.map(p => {
      if (p === '...') {
        return '<span class="px-1.5 text-slate-400 font-bold">…</span>';
      }
      const isActive = p === currentTxPage;
      const cls = isActive
        ? 'w-8 h-8 rounded-lg font-mono font-bold text-xs bg-slate-900 text-amber-300 border border-amber-400 shadow-xs cursor-default'
        : 'w-8 h-8 rounded-lg font-mono font-bold text-xs bg-white text-slate-700 border border-slate-200 hover:bg-amber-50 hover:border-amber-300 transition-colors cursor-pointer';
      return `<button type="button" onclick="goToTxPage(${p})" class="${cls}">${p}</button>`;
    }).join('');
  }
}

function renderUserTransactionsTable() {
  const table = document.getElementById('transactionHistoryTable');
  if (!table) return;

  const txs = getUserTransactions();
  const countBadge = document.getElementById('txCountBadge');
  if (countBadge) {
    countBadge.textContent = `${txs.length} ${txs.length === 1 ? 'Activity' : 'Activities'}`;
  }
  updateWithdrawalStatusBadges(txs);

  if (txs.length === 0) {
    renderTxPagination(0, 0);
    table.innerHTML = `
      <tr id="emptyTxRow" class="text-center">
        <td colspan="6" class="py-10 text-center text-slate-400 font-medium">
          <div class="flex flex-col items-center justify-center gap-2">
            <svg class="w-8 h-8 text-slate-300 mx-auto" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5"
                d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2" />
            </svg>
            <p class="text-xs">No transactions yet. Deposit funds to get started.</p>
          </div>
        </td>
      </tr>
    `;
    return;
  }

  const totalPages = Math.max(1, Math.ceil(txs.length / TX_PER_PAGE));
  if (currentTxPage > totalPages) currentTxPage = totalPages;
  const startIdx = (currentTxPage - 1) * TX_PER_PAGE;
  const pageTxs = txs.slice(startIdx, startIdx + TX_PER_PAGE);

  renderTxPagination(txs.length, totalPages);

  table.innerHTML = pageTxs.map(tx => {
    const badge = getTxBadgeConfig(tx.type);
    const amountStr = String(tx.amount || '');
    const isPositive = amountStr.startsWith('+') || (!amountStr.startsWith('-') && (tx.type === 'Deposit' || tx.type.includes('Profit') || tx.type.includes('Bonus')));
    const amountClass = isPositive ? 'text-emerald-600 font-bold' : (amountStr.startsWith('-') ? 'text-rose-600 font-bold' : 'text-slate-800 font-bold');
    const hash = tx.txHash || '0x' + Array(64).fill(0).map(() => Math.floor(Math.random() * 16).toString(16)).join('');
    const shortHash = hash.length > 14 ? `${hash.slice(0, 6)}...${hash.slice(-4)}` : hash;
    const timeDisplay = tx.time || formatTxDateTime(tx.isoTime);

    return `
      <tr class="hover:bg-amber-50/20 transition-colors animate-fade-in">
        <td class="py-3.5 px-4">
          <span class="inline-flex items-center gap-1.5 font-bold ${badge.className} px-2.5 py-1 rounded-md border text-[11px]">
            ${badge.icon}
            ${escapeHtml(tx.type)}
          </span>
        </td>
        <td class="py-3.5 px-4 font-bold text-slate-800">${escapeHtml(tx.asset || 'USDT')}</td>
        <td class="py-3.5 px-4 font-mono ${amountClass}">${escapeHtml(amountStr)}</td>
        <td class="py-3.5 px-4 font-mono text-slate-500">
          <button type="button" data-hash="${escapeHtml(hash)}" onclick="navigator.clipboard.writeText(this.dataset.hash).then(() => showToast('Tx Hash copied 📋', 'success'))" title="Click to copy full hash: ${escapeHtml(hash)}" class="inline-flex items-center gap-1 hover:text-amber-600 transition-colors cursor-pointer group">
            <span>${escapeHtml(shortHash)}</span>
            <svg class="w-3 h-3 opacity-40 group-hover:opacity-100 transition-opacity" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M8 16H6a2 2 0 01-2-2V6a2 2 0 012-2h8a2 2 0 012 2v2m-6 12h8a2 2 0 002-2v-8a2 2 0 00-2-2h-8a2 2 0 00-2 2v8a2 2 0 002 2z"/></svg>
          </button>
        </td>
        <td class="py-3.5 px-4 text-slate-400 text-[11px] whitespace-nowrap">${escapeHtml(timeDisplay)}</td>
        <td class="py-3.5 px-4 text-right">
          <span class="px-2.5 py-0.5 rounded-full ${getTxStatusBadgeClass(tx.status)} font-bold text-[10px] uppercase tracking-wider">${escapeHtml(tx.status || 'Completed')}</span>
        </td>
      </tr>
    `;
  }).join('');
}

async function syncTransactionsFromDb() {
  try {
    const email = currentUser.email;
    const uid = currentUser.id || localStorage.getItem('supabase_user_id');
    if (!email && !uid) return;

    const res = await authFetch(`/api/record-transaction?email=${encodeURIComponent(email || '')}&user_id=${encodeURIComponent(uid || '')}`);
    if (!res.ok) return;

    const json = await res.json();
    if (json.success && Array.isArray(json.transactions) && json.transactions.length > 0) {
      const localTxs = getUserTransactions();
      let changed = false;

      json.transactions.forEach(dbTx => {
        // Map database record to UI transaction object
        const rawType = (dbTx.type || '').toLowerCase();
        let displayType = 'Activity';
        let displayAsset = dbTx.asset || 'USDT';
        let displayAmount = '+$0.00';
        let rawAmt = parseFloat(dbTx.amount_usdt) || 0;

        if (rawType.includes('deposit')) {
          displayType = 'Deposit';
          displayAsset = dbTx.asset || 'USDT (BEP20)';
          displayAmount = `+$${rawAmt.toFixed(2)} USDT`;
        } else if (rawType.includes('buy')) {
          displayType = 'Buy GIGA';
          displayAsset = '1 GIGA ($30.00)';
          displayAmount = `-$30.00 USDT`;
          rawAmt = 30.00;
        } else if (rawType.includes('sell') || rawType.includes('profit')) {
          displayType = 'Sell Profit';
          displayAsset = 'USDT';
          displayAmount = `+$${(rawAmt > 0 ? rawAmt : 50.00).toFixed(2)} USDT`;
          rawAmt = rawAmt > 0 ? rawAmt : 50.00;
        } else if (rawType.includes('withdraw')) {
          displayType = 'Withdrawal';
          displayAsset = dbTx.asset || 'USDT (-6% Fee)';
          displayAmount = `-$${rawAmt.toFixed(2)}`;
        } else if (rawType.includes('referral') || rawType.includes('bonus')) {
          displayType = 'Referral Bonus';
          displayAsset = 'USDT';
          displayAmount = `+$${rawAmt.toFixed(2)} USDT`;
        }

        // Extract hash from notes if column doesn't have it
        let txHash = dbTx.tx_hash;
        if (!txHash && dbTx.notes) {
          const match = dbTx.notes.match(/0x[a-fA-F0-9]{16,64}/);
          if (match) txHash = match[0];
        }
        if (!txHash) {
          txHash = '0x' + Array(64).fill(0).map(() => Math.floor(Math.random() * 16).toString(16)).join('');
        }

        const targetStatus = (dbTx.status === 'completed' || dbTx.status === 'approved')
          ? 'Completed'
          : (dbTx.status === 'rejected' ? 'Rejected' : (dbTx.status ? (dbTx.status.charAt(0).toUpperCase() + dbTx.status.slice(1)) : 'Completed'));
        const dbApprovedAt = extractApprovedAtFromNotes(dbTx.notes);

        const mappedItem = {
          id: dbTx.id,
          type: displayType,
          asset: displayAsset,
          amount: displayAmount,
          rawAmount: rawAmt,
          txHash: txHash,
          time: formatTxDateTime(dbTx.created_at),
          isoTime: dbTx.created_at || new Date().toISOString(),
          status: targetStatus,
          ...(targetStatus === 'Completed' ? { completedAt: dbApprovedAt || dbTx.created_at || new Date().toISOString() } : {}),
          notes: dbTx.notes || '',
          orderId: dbTx.order_id || null
        };

        const existingIdx = localTxs.findIndex(t =>
          (dbTx.id && t.id === dbTx.id) ||
          (t.txHash && mappedItem.txHash && t.txHash.toLowerCase() === mappedItem.txHash.toLowerCase()) ||
          (mappedItem.orderId && t.orderId === mappedItem.orderId && t.type === mappedItem.type) ||
          (t.type === mappedItem.type && Math.abs((t.rawAmount || 0) - (mappedItem.rawAmount || 0)) < 0.05 && Math.abs(new Date(t.isoTime || 0) - new Date(mappedItem.isoTime || 0)) < 600000)
        );

        if (existingIdx !== -1) {
          const cur = localTxs[existingIdx];
          if (cur.status !== targetStatus) {
            cur.status = targetStatus;
            if (targetStatus === 'Completed' && !cur.completedAt) {
              cur.completedAt = dbApprovedAt || new Date().toISOString();
            }
            changed = true;
          } else if (targetStatus === 'Completed' && dbApprovedAt && cur.completedAt !== dbApprovedAt) {
            cur.completedAt = dbApprovedAt;
            changed = true;
          }
          if (dbTx.notes && cur.notes !== dbTx.notes) {
            cur.notes = dbTx.notes;
            changed = true;
          }
          if (dbTx.tx_hash && cur.txHash !== dbTx.tx_hash) {
            cur.txHash = dbTx.tx_hash;
            changed = true;
          }
          if (!cur.id && dbTx.id) {
            cur.id = dbTx.id;
            changed = true;
          }
        } else {
          localTxs.push(mappedItem);
          changed = true;
        }
      });

      if (changed) {
        // Sort descending by date
        localTxs.sort((a, b) => new Date(b.isoTime || 0) - new Date(a.isoTime || 0));
        saveUserTransactions(localTxs);
        renderUserTransactionsTable();
      }
    }
  } catch (err) {
    console.warn('DB transactions sync skipped:', err.message);
  }
}

function initUserActivityHistory() {
  // 1. Initial render from local per-user storage
  renderUserTransactionsTable();

  // 2. Sync from database in background
  syncTransactionsFromDb();

  // 3. Real-time background poller (every 8s) to update status immediately when Admin approves
  if (!window._cvTxDbPoller) {
    window._cvTxDbPoller = setInterval(() => {
      syncTransactionsFromDb();
    }, 8000);
  }
}

function initCopyActions() {
  const copyUserBtn = document.getElementById('copyUsernameBtn');
  if (copyUserBtn) {
    copyUserBtn.addEventListener('click', () => {
      navigator.clipboard.writeText(currentUser.username).then(() => {
        showToast(`Username copied: ${currentUser.username} 📋`, 'success');
      });
    });
  }
}

/* --------------------------------------------------------------------------
   5. Background Particle Canvas
   -------------------------------------------------------------------------- */
function initDashboardCanvas() {
  const canvas = document.getElementById('networkCanvas');
  if (!canvas) return;
  const ctx = canvas.getContext('2d');

  let width = (canvas.width = window.innerWidth);
  let height = (canvas.height = window.innerHeight);

  window.addEventListener('resize', () => {
    width = canvas.width = window.innerWidth;
    height = canvas.height = window.innerHeight;
  });

  const nodeCount = Math.floor(window.innerWidth / 40);
  const nodes = [];
  const colors = ['#D4AF37', '#FF007A', '#00DFD8', '#7928CA', '#0070F3'];

  for (let i = 0; i < nodeCount; i++) {
    nodes.push({
      x: Math.random() * width,
      y: Math.random() * height,
      vx: (Math.random() - 0.5) * 0.7,
      vy: (Math.random() - 0.5) * 0.7,
      radius: Math.random() * 2 + 1,
      color: colors[Math.floor(Math.random() * colors.length)]
    });
  }

  function render() {
    ctx.clearRect(0, 0, width, height);

    for (let i = 0; i < nodes.length; i++) {
      for (let j = i + 1; j < nodes.length; j++) {
        const dx = nodes[i].x - nodes[j].x;
        const dy = nodes[i].y - nodes[j].y;
        const dist = Math.sqrt(dx * dx + dy * dy);

        if (dist < 110) {
          ctx.strokeStyle = nodes[i].color;
          ctx.globalAlpha = (1 - dist / 110) * 0.18;
          ctx.lineWidth = 0.8;
          ctx.beginPath();
          ctx.moveTo(nodes[i].x, nodes[i].y);
          ctx.lineTo(nodes[j].x, nodes[j].y);
          ctx.stroke();
        }
      }
    }

    ctx.globalAlpha = 0.6;
    nodes.forEach(node => {
      ctx.fillStyle = node.color;
      ctx.fillRect(node.x - 1.5, node.y - 1.5, 3, 3);

      node.x += node.vx;
      node.y += node.vy;

      if (node.x < 0 || node.x > width) node.vx *= -1;
      if (node.y < 0 || node.y > height) node.vy *= -1;
    });

    requestAnimationFrame(render);
  }

  render();
}

/* --------------------------------------------------------------------------
   6. Toast Notifications
   -------------------------------------------------------------------------- */
function showToast(message, type = 'info') {
  let container = document.getElementById('toastContainer');
  if (!container) {
    container = document.createElement('div');
    container.id = 'toastContainer';
    container.className = 'fixed bottom-24 right-4 sm:right-6 z-50 flex flex-col gap-2 pointer-events-none';
    document.body.appendChild(container);
  }

  const toast = document.createElement('div');
  let borderClass = 'border-amber-500';
  let iconSvg = `<svg class="w-5 h-5 text-amber-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M13 16h-1v-4h-1m1-4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"/></svg>`;

  if (type === 'success') {
    borderClass = 'border-emerald-500';
    iconSvg = `<svg class="w-5 h-5 text-emerald-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 13l4 4L19 7"/></svg>`;
  } else if (type === 'error') {
    borderClass = 'border-red-500';
    iconSvg = `<svg class="w-5 h-5 text-red-500" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"/></svg>`;
  }

  toast.className = `flex items-center gap-3 bg-white border-2 ${borderClass} px-4 py-3 rounded-xl shadow-2xl text-slate-800 text-sm font-medium transform transition-all duration-300 translate-y-2 opacity-0 pointer-events-auto`;
  toast.innerHTML = `
    ${iconSvg}
    <span>${escapeHtml(message)}</span>
  `;

  container.appendChild(toast);
  requestAnimationFrame(() => {
    toast.classList.remove('translate-y-2', 'opacity-0');
  });

  setTimeout(() => {
    toast.classList.add('opacity-0', '-translate-y-2');
    setTimeout(() => toast.remove(), 300);
  }, 4000);
}

/* --------------------------------------------------------------------------
   7. Referral System ($5 Fixed Bonus for $30+ Deposit, Tracking & Invited Modal)
   -------------------------------------------------------------------------- */
function initReferralSystem() {
  const codeDisplay = document.getElementById('userRefCodeDisplay');
  const linkInput = document.getElementById('userRefLinkInput');
  const copyCodeBtn = document.getElementById('copyRefCodeBtn');
  const copyLinkBtn = document.getElementById('copyRefLinkBtn');
  const shareBtn = document.getElementById('shareRefBtn');
  const refCountEl = document.getElementById('totalReferralsCount');
  const refEarnedEl = document.getElementById('totalReferralEarned');
  const invitedCardBtn = document.getElementById('invitedCardBtn');

  // Modal elements
  const invitedModal = document.getElementById('invitedUsersModal');
  const closeInvitedBtn = document.getElementById('closeInvitedModal');
  const closeFooterBtn = document.getElementById('modalCloseFooterBtn');
  const modalCopyLinkBtn = document.getElementById('modalCopyRefLinkBtn');
  const modalEarnedEl = document.getElementById('modalReferralEarned');
  const modalQualifiedEl = document.getElementById('modalQualifiedCount');
  const modalCodeDisplay = document.getElementById('modalRefCodeDisplay');
  const tableBody = document.getElementById('invitedUsersTableBody');
  const emptyState = document.getElementById('invitedUsersEmpty');

  if (codeDisplay) {
    codeDisplay.textContent = currentUser.referralCode;
  }
  if (modalCodeDisplay) {
    modalCodeDisplay.textContent = currentUser.referralCode;
  }

  // Pre-fill cached stats immediately to avoid layout flicker
  const emailKey = currentUser.email ? currentUser.email.toLowerCase().replace(/[^a-z0-9]/g, '_') : 'guest';
  const cachedEarned = localStorage.getItem(`cv_ref_earned_${emailKey}`);
  const cachedCount = localStorage.getItem(`cv_ref_count_${emailKey}`);
  if (cachedEarned && refEarnedEl) refEarnedEl.textContent = `$${parseFloat(cachedEarned).toFixed(2)}`;
  if (cachedCount && refCountEl) refCountEl.textContent = cachedCount;

  // Construct referral link using current origin or production domain
  let baseUrl = window.location.origin;
  if (!baseUrl.includes('localhost') && !baseUrl.includes('127.0.0.1')) {
    baseUrl = 'https://www.chainviora.com';
  }
  const refLink = `${baseUrl}/?ref=${currentUser.referralCode}`;

  if (linkInput) {
    linkInput.value = refLink;
  }

  // Helper: Retrieve and merge referrals from Backend + LocalStorage
  async function loadReferrals() {
    let list = [];

    // 1. Read local storage cache
    try {
      const local = JSON.parse(localStorage.getItem(`chainviora_ref_list_${currentUser.referralCode}`) || '[]');
      if (Array.isArray(local)) list = local;
    } catch (e) { }

    // 2. Fetch from backend API
    try {
      const res = await authFetch(`/api/get-referrals?ref_code=${currentUser.referralCode}`);
      if (res.ok) {
        const data = await res.json();
        if (data.success && Array.isArray(data.referrals)) {
          // Merge avoiding email duplicates
          data.referrals.forEach(remote => {
            const idx = list.findIndex(l => l.email?.toLowerCase() === remote.email?.toLowerCase());
            if (idx >= 0) {
              list[idx] = { ...list[idx], ...remote };
            } else {
              list.push(remote);
            }
          });
        }
      }
    } catch (apiErr) {
      console.warn('Referrals API fetch skipped:', apiErr.message);
    }

    // Cache merged
    localStorage.setItem(`chainviora_ref_list_${currentUser.referralCode}`, JSON.stringify(list));
    localStorage.setItem(`chainviora_ref_count_${currentUser.referralCode}`, list.length.toString());

    return list;
  }

  // Helper: Refresh UI counts and auto-credit new $5 referral bonuses
  async function refreshReferralStats() {
    const list = await loadReferrals();

    const totalInvited = list.length;
    let qualifiedCount = 0;

    list.forEach(item => {
      const isQualified = (parseFloat(item.deposit_amount || item.depositAmount || 0) >= 30) || item.bonus_awarded === true || item.bonusPaid === true;
      if (isQualified) qualifiedCount++;
    });

    const totalEarned = qualifiedCount * 5.00;

    // Update Refer & Earn box on dashboard
    if (refCountEl) refCountEl.textContent = totalInvited;
    if (refEarnedEl) refEarnedEl.textContent = `$${totalEarned.toFixed(2)}`;

    // Update modal summary stats
    if (modalEarnedEl) modalEarnedEl.textContent = `$${totalEarned.toFixed(2)}`;
    if (modalQualifiedEl) modalQualifiedEl.textContent = `${qualifiedCount} Qualified`;

    // Persist to localStorage
    const userEmailKey = currentUser.email ? currentUser.email.toLowerCase().replace(/[^a-z0-9]/g, '_') : 'guest';
    localStorage.setItem(`cv_ref_earned_${userEmailKey}`, totalEarned.toString());
    localStorage.setItem(`cv_ref_count_${userEmailKey}`, totalInvited.toString());

    // Check if new bonuses were earned that haven't been notified yet
    const creditedKey = `cv_ref_bonus_credited_${currentUser.referralCode}`;
    const alreadyCredited = parseFloat(localStorage.getItem(creditedKey) || '0');

    if (totalEarned > alreadyCredited) {
      const bonusDiff = totalEarned - alreadyCredited;
      localStorage.setItem(creditedKey, totalEarned.toString());

      // Trigger cross-device sync to pull in the permanently credited server balance
      if (typeof syncCrossDeviceState === 'function') {
        syncCrossDeviceState();
      }

      showToast(`🎉 +$${bonusDiff.toFixed(2)} Referral Bonus credited to your account from invited friends!`, 'success');
    }

    return list;
  }

  // Helper: Render Invited Users List Table inside Modal
  function renderInvitedModal(list) {
    if (!tableBody) return;
    tableBody.innerHTML = '';

    if (!list || list.length === 0) {
      if (emptyState) emptyState.classList.remove('hidden');
      return;
    }

    if (emptyState) emptyState.classList.add('hidden');

    list.forEach(user => {
      const username = user.username || 'Member';
      const email = user.email || 'user@example.com';
      const date = user.date || (user.created_at ? new Date(user.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : 'Recent');
      const depositAmt = parseFloat(user.deposit_amount || user.depositAmount || 0);
      const isQualified = depositAmt >= 30 || user.bonus_awarded === true || user.bonusPaid === true;

      const tr = document.createElement('tr');
      tr.className = 'hover:bg-amber-50/40 transition-colors';
      tr.innerHTML = `
        <td class="py-3 px-3">
          <div class="flex items-center gap-2.5">
            <div class="w-7 h-7 rounded-full bg-gradient-to-tr from-amber-400 to-amber-600 text-white font-black flex items-center justify-center text-[10px] shadow-2xs shrink-0">
              ${escapeHtml(username.slice(0, 2).toUpperCase())}
            </div>
            <div class="min-w-0">
              <div class="font-bold text-slate-800 text-xs truncate">${escapeHtml(username)}</div>
              <div class="text-[11px] text-slate-400 font-mono truncate">${escapeHtml(email)}</div>
            </div>
          </div>
        </td>
        <td class="py-3 px-3 text-center">
          <span class="font-mono font-bold ${depositAmt > 0 ? 'text-emerald-700' : 'text-slate-400'} text-xs">
            $${depositAmt.toFixed(2)}
          </span>
          <div class="text-[9px] text-slate-400">${escapeHtml(date)}</div>
        </td>
        <td class="py-3 px-3 text-right">
          ${isQualified
          ? `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300 shadow-2xs">
                <span>✓</span> +$5.00 Earned
              </span>`
          : `<span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-50 text-amber-700 border border-amber-200">
                <span>⏳</span> Pending ($30+ needed)
              </span>`
        }
        </td>
      `;
      tableBody.appendChild(tr);
    });
  }

  // Initial stats calculation
  refreshReferralStats();

  // Open Modal Handler (when clicking on "Invited" box)
  if (invitedCardBtn) {
    invitedCardBtn.addEventListener('click', async () => {
      if (!invitedModal) return;
      invitedModal.classList.remove('hidden');
      invitedModal.classList.add('flex');

      // Refresh list
      const list = await refreshReferralStats();
      renderInvitedModal(list);
    });
  }

  // Close Modal Handlers
  function closeInvitedModal() {
    if (invitedModal) {
      invitedModal.classList.add('hidden');
      invitedModal.classList.remove('flex');
    }
  }

  if (closeInvitedBtn) closeInvitedBtn.addEventListener('click', closeInvitedModal);
  if (closeFooterBtn) closeFooterBtn.addEventListener('click', closeInvitedModal);
  if (invitedModal) {
    invitedModal.addEventListener('click', (e) => {
      if (e.target === invitedModal) closeInvitedModal();
    });
  }

  // Modal Copy Link Button
  if (modalCopyLinkBtn) {
    modalCopyLinkBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(refLink);
        showToast('Referral link copied! Share with friends 🚀', 'success');
      } catch (e) {
        showToast(`Referral Link: ${refLink}`, 'info');
      }
    });
  }

  // Copy 6-Digit Code
  if (copyCodeBtn) {
    copyCodeBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(currentUser.referralCode);
        showToast(`Referral Code ${currentUser.referralCode} copied!`, 'success');
      } catch (err) {
        showToast(`Referral Code: ${currentUser.referralCode}`, 'info');
      }
    });
  }

  // Copy Full Shareable Link
  if (copyLinkBtn) {
    copyLinkBtn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(refLink);
        showToast('Referral Link copied to clipboard! 🚀', 'success');
      } catch (err) {
        if (linkInput) {
          linkInput.select();
          document.execCommand('copy');
          showToast('Referral Link copied!', 'success');
        }
      }
    });
  }

  // Share via WhatsApp / Web Share API
  if (shareBtn) {
    shareBtn.addEventListener('click', async () => {
      const shareText = `🚀 Welcome to the GIGACHAIN Ecosystem!

The Next-Generation Decentralized Liquidity Protocol powering Fixed-Rate Trading, Algorithmic Queue Matching, and Realized Yield Distribution.

🎁 Special Invitation Bonus:
Sign up using my Referral Code: ${currentUser.referralCode} to unlock your verified Web3 account and claim an instant +$5.00 USDT Welcome Bonus on your first vault deposit!

🔥 Why Join GIGACHAIN?
✅ 100% On-Chain Verifiable on BNB Smart Chain (BEP20)
✅ Fixed-Rate $30 GIGA Buy & $50 Queue Sell Settlement
✅ Algorithmic Queue Matching & Fast Settlements
✅ Automated Cross-Device Synchronized Vault

👉 Register & Claim Your Access Here:
${refLink}`;

      if (navigator.share) {
        try {
          await navigator.share({
            title: 'GIGACHAIN Protocol — Web3 Ecosystem',
            text: shareText
          });
          return;
        } catch (e) {
          if (e && e.name === 'AbortError') return;
        }
      }

      // WhatsApp Web / App share fallback
      const waUrl = `https://api.whatsapp.com/send?text=${encodeURIComponent(shareText)}`;
      window.open(waUrl, '_blank');
    });
  }
}

/* --------------------------------------------------------------------------
   7. Buy & Sell GIGA Marketplace (100 Pool & Pending Sell Queue)
   -------------------------------------------------------------------------- */
function initBuySellMarket() {
  const poolTableBody = document.getElementById('buyPoolTableBody');
  const searchInput = document.getElementById('buySearchInput');
  const quickBuyBtn = document.getElementById('quickBuyBtn');
  const pendingContainer = document.getElementById('pendingSellListContainer');
  const pendingBadge = document.getElementById('pendingSellBadge');
  const pendingCountDisplay = document.getElementById('pendingCountDisplay');
  const pendingValueDisplay = document.getElementById('pendingValueDisplay');

  // ✅ User-specific localStorage key prefix — ensures total data isolation
  const userEmail = currentUser.email ? currentUser.email.toLowerCase().replace(/[^a-z0-9]/g, '_') : 'guest';
  const KEY_POOL = `cv_pool_${userEmail}`;
  const KEY_SELLS = `cv_sells_${userEmail}`;
  const KEY_BALANCE = `cv_balance_${userEmail}`;

  // 1. Get or generate 100 GIGA buy pool (user-specific)
  function getPool() {
    let pool = [];
    const saved = localStorage.getItem(KEY_POOL);
    if (saved) {
      try {
        pool = JSON.parse(saved);
      } catch (e) { }
    }
    if (!Array.isArray(pool) || pool.length !== 100) {
      pool = [];
      for (let i = 1; i <= 100; i++) {
        pool.push({
          id: `GIGA-${String(i).padStart(3, '0')}`,
          amount: 1,
          price: 30.00,
          status: 'Available'
        });
      }
      localStorage.setItem(KEY_POOL, JSON.stringify(pool));
    }
    return pool;
  }

  function savePool(pool) {
    localStorage.setItem(KEY_POOL, JSON.stringify(pool));
  }

  // 2. Get user's pending sell list (user-specific, server-authoritative — never invent fake client orders)
  function getPendingSells() {
    let pending = [];
    const saved = localStorage.getItem(KEY_SELLS);
    if (saved) {
      try {
        pending = JSON.parse(saved);
      } catch (e) { }
    }
    if (!Array.isArray(pending)) {
      pending = [];
    }

    pending.forEach(item => {
      if (item.matchedBuyers === undefined) {
        item.matchedBuyers = item.status === 'Completed' ? 3 : 0;
      }
      if (!item.status) {
        item.status = item.matchedBuyers >= 3 ? 'Completed' : 'Pending';
      }
    });
    return pending;
  }

  function savePendingSells(pending) {
    localStorage.setItem(KEY_SELLS, JSON.stringify(pending));
  }

  // 3. Render the 100 GIGA buy table
  function renderPoolTable(filterQuery = '') {
    if (!poolTableBody) return;
    const pool = getPool();
    poolTableBody.innerHTML = '';

    const query = filterQuery.trim().toLowerCase();
    const filtered = query
      ? pool.filter(item => item.id.toLowerCase().includes(query))
      : pool;

    if (filtered.length === 0) {
      poolTableBody.innerHTML = `
        <tr>
          <td colspan="4" class="py-6 text-center text-slate-400">
            No orders found matching "${escapeHtml(filterQuery)}".
          </td>
        </tr>
      `;
      return;
    }

    const lockButtons = Boolean(isExecutingBuy || window._isExecutingBuyGiga);
    filtered.forEach((item) => {
      const tr = document.createElement('tr');
      tr.className = 'hover:bg-amber-50/40 transition-colors';
      tr.innerHTML = `
        <td class="py-3 px-4 font-bold text-slate-800">
          <span class="inline-flex items-center gap-1.5">
            <span class="w-5 h-5 rounded-full bg-amber-500 text-white text-[10px] font-black flex items-center justify-center shadow-xs">G</span>
            <span>${escapeHtml(item.amount)} GIGA</span>
          </span>
        </td>
        <td class="py-3 px-4 font-mono font-bold text-emerald-700">$${item.price.toFixed(2)}</td>
        <td class="py-3 px-4">
          <span class="px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-800 font-bold text-[10px]">
            ${escapeHtml(item.status)}
          </span>
        </td>
        <td class="py-3 px-4 text-right">
          <button type="button" data-id="${escapeHtml(item.id)}" ${lockButtons ? 'disabled' : ''}
            class="buy-unit-btn px-3.5 py-1.5 rounded-lg btn-rainbow-glow text-xs font-bold shadow-xs ${lockButtons ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'}">
            Buy ($30)
          </button>
        </td>
      `;
      poolTableBody.appendChild(tr);
    });

    // Attach click events to all buy buttons
    poolTableBody.querySelectorAll('.buy-unit-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const orderId = btn.getAttribute('data-id');
        executeBuyGiga(orderId);
      });
    });
  }

  // 4. Render User's Pending & Completed Sells
  function renderPendingSells() {
    window.renderPendingSellsGlobal = renderPendingSells;
    const pending = getPendingSells();
    const activePending = pending.filter(item => item.status !== 'Completed');
    const completedItems = pending.filter(item => item.status === 'Completed');
    const pendingCount = activePending.length;

    if (pendingBadge) pendingBadge.textContent = `${pendingCount} Pending`;
    if (pendingCountDisplay) pendingCountDisplay.textContent = `${pendingCount} GIGA`;

    const profitDisplay = document.getElementById('profitBalanceDisplay');
    const profitDisplaySell = document.getElementById('profitBalanceDisplaySellCard');
    if (profitDisplay) profitDisplay.textContent = `$${currentUser.lifetimeProfit.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    if (profitDisplaySell) profitDisplaySell.textContent = `$${currentUser.lifetimeProfit.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    updateBalanceDisplays();

    if (!pendingContainer) return;

    if (pending.length === 0) {
      pendingContainer.innerHTML = `
        <div id="emptyPendingSellNotice" class="p-6 rounded-xl border border-dashed border-slate-200 text-center text-slate-400">
          <svg class="w-8 h-8 text-slate-300 mx-auto mb-1.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="1.5" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
          </svg>
          <p class="text-xs font-medium">No GIGA in Sell queue.</p>
          <p class="text-[11px] text-slate-400 mt-0.5">When you buy from the 100 pool, it appears here as Pending Sell.</p>
        </div>
      `;
      return;
    }

    pendingContainer.innerHTML = '';
    pending.forEach(item => {
      const isComplete = item.status === 'Completed' || (item.matchedBuyers >= 3);
      const card = document.createElement('div');

      if (isComplete) {
        card.className = 'p-3 rounded-xl bg-emerald-50/70 border border-emerald-200 flex items-center justify-between hover:border-emerald-300 transition-colors shadow-2xs';
        card.innerHTML = `
          <div class="flex items-center gap-2.5">
            <div class="w-8 h-8 rounded-lg bg-emerald-100 text-emerald-700 flex items-center justify-center font-black text-xs shadow-xs">
              ✓
            </div>
            <div>
              <div class="flex items-center gap-1.5">
                <span class="font-mono font-bold text-slate-900 text-xs">${escapeHtml(item.orderId)}</span>
                <span class="text-[10px] font-bold text-emerald-700 bg-emerald-100 px-1.5 py-0.2 rounded border border-emerald-200">1 GIGA</span>
              </div>
              <p class="text-[10px] text-slate-500">${escapeHtml(item.completedAt || item.timestamp)}</p>
            </div>
          </div>
          <div class="text-right">
            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-800 font-bold text-[10px] border border-emerald-300">
              <span class="w-1.5 h-1.5 rounded-full bg-emerald-500"></span>
              Sell Complete
            </span>
            <p class="text-[11px] font-mono font-black text-emerald-700 mt-0.5">+$50.00 Profit</p>
          </div>
        `;
      } else {
        const matched = item.matchedBuyers || 0;
        card.className = 'p-3 rounded-xl bg-slate-50 border border-slate-200 flex items-center justify-between hover:border-amber-300 transition-colors shadow-2xs';
        card.innerHTML = `
          <div class="flex items-center gap-2.5">
            <div class="w-8 h-8 rounded-lg bg-amber-100 text-amber-800 flex items-center justify-center font-black text-xs shadow-xs">
              ⏳
            </div>
            <div>
              <div class="flex items-center gap-1.5">
                <span class="font-mono font-bold text-slate-900 text-xs">${escapeHtml(item.orderId)}</span>
                <span class="text-[10px] font-bold text-amber-700 bg-amber-50 px-1.5 py-0.2 rounded border border-amber-200">1 GIGA</span>
              </div>
              <p class="text-[10px] text-slate-400">${escapeHtml(item.timestamp)} • Unit: $30.00</p>
            </div>
          </div>
          <div class="text-right">
            <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-100 text-amber-900 border-amber-300 font-bold text-[10px] border">
              <span class="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse"></span>
              Pending Sell
            </span>
            <!-- Hidden from UI, preserved in background and DOM -->
            <p class="hidden text-[10px] font-mono font-bold text-slate-500 mt-0.5" data-matched="${matched}">
              ${matched === 2 ? 'Waiting for 3rd Buyer (2/3)' : (matched === 1 ? 'Waiting for 2nd Buyer (1/3)' : 'In Queue (0/3)')}
            </p>
          </div>
        `;
      }
      pendingContainer.appendChild(card);
    });
  }

  // 5. Execute Buy Action (Server-Authoritative Atomic Buy with 3-Buyer Matching & Double-Click Guard)
  let isExecutingBuy = false;
  function setBuyButtonsDisabled(disabled) {
    document.querySelectorAll('.buy-unit-btn').forEach(b => {
      b.disabled = disabled;
      b.classList.toggle('opacity-50', disabled);
      b.classList.toggle('cursor-not-allowed', disabled);
    });
    if (quickBuyBtn) {
      quickBuyBtn.disabled = disabled;
      quickBuyBtn.classList.toggle('opacity-50', disabled);
      quickBuyBtn.classList.toggle('cursor-not-allowed', disabled);
    }
  }

  async function executeBuyGiga(specificOrderId = null) {
    if (isExecutingBuy || window._isExecutingBuyGiga) return;
    isExecutingBuy = true;
    window._isExecutingBuyGiga = true;
    setBuyButtonsDisabled(true);
    const cost = 30.00;

    try {
      // Verify main balance has at least $30 USDT locally before hitting server
      if (currentUser.usdtBalance < cost) {
        showToast(`Insufficient USDT Balance! You have $${currentUser.usdtBalance.toFixed(2)}, but need $30.00 to buy 1 GIGA. Please Deposit funds first.`, 'error');
        const depModal = document.getElementById('depositModal');
        if (depModal) {
          setTimeout(() => {
            depModal.classList.remove('hidden');
            depModal.classList.add('flex');
          }, 800);
        }
        return;
      }

      const uniqueSuffix = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
        ? crypto.randomUUID().slice(0, 8).toUpperCase()
        : `${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).slice(2, 6).toUpperCase()}`;
      const backgroundOrderId = `GIGA-ORD-${uniqueSuffix}`;

      // ✅ Server-First Authoritative Purchase (JWT auth + atomic balance lock + idempotency key + single tx)
      const buyRes = await authFetch('/api/marketplace-buy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_id: currentUser.id || localStorage.getItem('supabase_user_id'),
          email: currentUser.email,
          username: currentUser.username,
          background_order_id: backgroundOrderId,
          idempotency_key: backgroundOrderId
        })
      });
      const buyData = await buyRes.json().catch(() => ({}));

      if (!buyRes.ok || !buyData || !buyData.success || !buyData.order) {
        showToast((buyData && buyData.error) || 'Purchase failed. Please refresh and check your USDT balance.', 'error');
        // Refresh true server state so UI matches DB
        await syncCrossDeviceState();
        return;
      }

      // Server confirmed & persisted the buy! Now update local UI state cleanly from server response
      const serverOrder = buyData.order;
      const sellOrderId = serverOrder.orderId;

      if (buyData.new_usdt_balance !== undefined) {
        currentUser.usdtBalance = parseFloat(buyData.new_usdt_balance);
      } else {
        currentUser.usdtBalance = Math.max(0, currentUser.usdtBalance - cost);
      }
      currentUser.totalGigaBought = parseInt(buyData.new_giga_balance || ((currentUser.totalGigaBought || 0) + 1), 10);
      currentUser.gigaBalance = currentUser.totalGigaBought;

      const pending = getPendingSells();
      if (!pending.some(p => p.orderId === sellOrderId)) {
        pending.unshift(serverOrder);
      }
      savePendingSells(pending);

      // Re-blend purchased GIGA back into 100 pool at a randomized position
      const pool = getPool();
      const targetIdx = specificOrderId
        ? pool.findIndex(i => i.id === specificOrderId)
        : Math.floor(Math.random() * pool.length);

      const safeIdx = targetIdx >= 0 ? targetIdx : 0;
      pool.splice(safeIdx, 1);
      const randomSlot = Math.floor(Math.random() * pool.length);
      pool.splice(randomSlot, 0, {
        id: `GIGA-${String(Math.floor(1 + Math.random() * 999)).padStart(3, '0')}`,
        backgroundOrderId: serverOrder.backgroundOrderId || backgroundOrderId,
        amount: 1,
        price: 30.00,
        status: 'Available'
      });

      while (pool.length < 100) {
        pool.push({
          id: `GIGA-${String(pool.length + 1).padStart(3, '0')}`,
          backgroundOrderId: `GIGA-ORD-${Math.floor(100000 + Math.random() * 900000)}`,
          amount: 1,
          price: 30.00,
          status: 'Available'
        });
      }
      savePool(pool);

      // Add to local activity table ONLY (already recorded in DB by /api/marketplace-buy!)
      logUserActivity({
        id: (buyData.activity && buyData.activity.id) || undefined,
        type: 'Buy GIGA',
        asset: '1 GIGA ($30.00)',
        amount: '-$30.00 USDT',
        rawAmount: 30.00,
        txHash: buyData.tx_hash || generateTxHash(),
        orderId: sellOrderId,
        status: 'Completed',
        notes: `Bought 1 GIGA ($30.00) — Placed in Sell Queue (${sellOrderId})`,
        skipServerRecord: true
      });

      localStorage.setItem('gigachain_current_user', JSON.stringify(currentUser));

      // Re-render UI
      renderPoolTable(searchInput ? searchInput.value : '');
      renderPendingSells();
      updateBalanceDisplays();

      // Open Buy Successfully Popup Modal
      openSuccessModal(sellOrderId);
      showToast(`Successfully bought 1 GIGA for $30.00! Placed in Sell queue as Pending`, 'success');
    } catch (err) {
      console.error('Execute buy GIGA error:', err);
      showToast('Network error during purchase. Please check your connection and refresh.', 'error');
    } finally {
      isExecutingBuy = false;
      window._isExecutingBuyGiga = false;
      setBuyButtonsDisabled(false);
    }
  }

  // 6. Sync user's marketplace orders from Supabase on load
  async function syncMarketplaceOrdersFromDb() {
    try {
      const email = currentUser.email;
      const uid = currentUser.id || localStorage.getItem('supabase_user_id');
      if (!email && !uid) return;

      const res = await authFetch(`/api/get-marketplace-orders?email=${encodeURIComponent(email || '')}&user_id=${encodeURIComponent(uid || '')}`);
      if (!res.ok) return;
      const json = await res.json();
      if (json.success && Array.isArray(json.orders) && !isExecutingBuy) {
        const localPending = getPendingSells();
        const serverOrders = json.orders.map(dbOrder => {
          const oId = dbOrder.orderId || dbOrder.sell_order_code || dbOrder.order_id;
          const bgId = dbOrder.backgroundOrderId || dbOrder.background_order_id || dbOrder.order_id;
          const existing = localPending.find(p => (oId && p.orderId === oId) || (bgId && p.backgroundOrderId === bgId));
          const dbMatched = dbOrder.matchedBuyers !== undefined ? dbOrder.matchedBuyers : (dbOrder.matched_buyers || 0);
          const dbStatus = (dbOrder.status === 'completed' || dbOrder.status === 'Completed') ? 'Completed' : 'Pending';

          if (existing && existing.status !== 'Completed' && dbStatus === 'Completed') {
            logUserActivity({
              type: 'Sell Profit',
              asset: 'USDT',
              amount: '+$50.00 USDT',
              rawAmount: 50.00,
              txHash: generateTxHash(),
              orderId: oId,
              status: 'Completed',
              notes: `Sell Queue ${oId} completed — +$50.00 Profit credited`,
              skipServerRecord: true
            });
          }

          return {
            orderId: oId || `#SELL-${Math.floor(100000 + Math.random() * 900000)}`,
            backgroundOrderId: bgId || `GIGA-ORD-${Math.floor(100000 + Math.random() * 900000)}`,
            amount: parseFloat(dbOrder.amount) || 1,
            price: parseFloat(dbOrder.price || dbOrder.unit_price) || 30.00,
            profit: parseFloat(dbOrder.profit || dbOrder.profit_amount) || 50.00,
            matchedBuyers: dbMatched,
            requiredBuyers: dbOrder.requiredBuyers || dbOrder.required_buyers || 3,
            timestamp: dbOrder.timestamp || (dbOrder.created_at ? new Date(dbOrder.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })),
            status: dbStatus
          };
        });

        savePendingSells(serverOrders);
        renderPendingSells();
      }
    } catch (e) {
      console.warn('Marketplace DB sync skipped (offline or initial setup):', e.message);
    }
  }

  // Sync on load
  syncMarketplaceOrdersFromDb();

  // 7. Buy Success Modal Handlers
  const successModal = document.getElementById('buySuccessModal');
  const closeSuccessBtn = document.getElementById('closeBuySuccessBtn');
  const successOrderIdEl = document.getElementById('buySuccessOrderId');

  function openSuccessModal(orderId) {
    if (successOrderIdEl) successOrderIdEl.textContent = orderId;
    if (successModal) {
      successModal.classList.remove('hidden');
      successModal.classList.add('flex');
    }
  }

  function closeSuccessModal() {
    if (successModal) {
      successModal.classList.add('hidden');
      successModal.classList.remove('flex');
    }
  }

  if (closeSuccessBtn) {
    closeSuccessBtn.addEventListener('click', closeSuccessModal);
  }

  if (successModal) {
    successModal.addEventListener('click', (e) => {
      if (e.target === successModal) closeSuccessModal();
    });
  }

  // Bind Quick Buy button (if present)
  if (quickBuyBtn) {
    quickBuyBtn.addEventListener('click', () => {
      executeBuyGiga();
    });
  }

  // Bind search input
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      renderPoolTable(e.target.value);
    });
  }

  // Initial render
  renderPoolTable();
  renderPendingSells();
}

/* --------------------------------------------------------------------------
   8. System Notifications & Admin Broadcasts (Ready for Admin Panel)
   -------------------------------------------------------------------------- */
function initNotificationSystem() {
  const notifBtn = document.getElementById('notificationBtn');
  const notifModal = document.getElementById('notificationModal');
  const closeBtn = document.getElementById('closeNotificationModal');
  const closeFooterBtn = document.getElementById('closeNotificationModalBtn');
  const notifBadge = document.getElementById('notifBadge');
  const listContainer = document.getElementById('notificationListContainer');

  function openNotif() {
    if (!notifModal) return;
    notifModal.classList.remove('hidden');
    notifModal.classList.add('flex');
    if (notifBadge) {
      // Fade out badge ping once user opens notifications
      notifBadge.style.opacity = '0.35';
    }
  }

  function closeNotif() {
    if (!notifModal) return;
    notifModal.classList.add('hidden');
    notifModal.classList.remove('flex');
  }

  if (notifBtn) notifBtn.addEventListener('click', openNotif);
  if (closeBtn) closeBtn.addEventListener('click', closeNotif);
  if (closeFooterBtn) closeFooterBtn.addEventListener('click', closeNotif);

  if (notifModal) {
    notifModal.addEventListener('click', (e) => {
      if (e.target === notifModal) closeNotif();
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && notifModal && !notifModal.classList.contains('hidden')) {
      closeNotif();
    }
  });

  // Helper: Format notification message with bullet points, callouts, and paragraphs
  function formatNotificationContent(rawTitle, rawMessage) {
    let title = (rawTitle || 'Announcement').trim();
    let text = (rawMessage || '').trim();

    // 1. Avoid duplicate title: If first line of message equals or closely mirrors title, strip it
    const lines = text.split('\n');
    if (lines.length > 0) {
      const cleanFirstLine = lines[0].replace(/^[\p{Emoji}\s]+/gu, '').trim().toLowerCase();
      const cleanTitle = title.replace(/^[\p{Emoji}\s]+/gu, '').trim().toLowerCase();
      if (cleanFirstLine && cleanTitle && (cleanFirstLine === cleanTitle || cleanFirstLine.includes(cleanTitle) || cleanTitle.includes(cleanFirstLine))) {
        lines.shift();
        while (lines.length > 0 && !lines[0].trim()) lines.shift();
        text = lines.join('\n');
      }
    }

    // 2. Split message by paragraphs (double line breaks)
    const paragraphs = text.split(/\n\s*\n/);
    let html = '';

    paragraphs.forEach(para => {
      para = para.trim();
      if (!para) return;

      const subLines = para.split('\n').map(l => l.trim()).filter(Boolean);
      const hasBullets = subLines.some(l => l.startsWith('- ') || l.startsWith('• ') || l.startsWith('* '));

      if (hasBullets) {
        // Render as an elegant bulleted card / list
        let listBlock = `<div class="my-3 p-3.5 sm:p-4 rounded-xl bg-slate-50 border border-slate-200/90 shadow-2xs space-y-2">`;
        subLines.forEach(l => {
          if (l.startsWith('- ') || l.startsWith('• ') || l.startsWith('* ')) {
            const itemText = l.replace(/^[-•*]\s*/, '');
            listBlock += `
              <div class="flex items-start gap-2.5 text-xs sm:text-sm font-medium text-slate-800">
                <span class="w-1.5 h-1.5 rounded-full bg-amber-500 mt-2 shrink-0"></span>
                <span class="leading-relaxed">${escapeHtml(itemText)}</span>
              </div>
            `;
          } else {
            listBlock += `<div class="text-xs sm:text-sm font-bold text-slate-900 mb-1 flex items-center gap-1.5">${escapeHtml(l)}</div>`;
          }
        });
        listBlock += `</div>`;
        html += listBlock;
      } else if (para.startsWith('💎') || para.startsWith('🎯') || para.startsWith('🎁') || para.startsWith('🔥') || para.startsWith('⚡') || para.startsWith('👉')) {
        // Render as an attractive callout banner
        html += `
          <div class="my-2.5 p-3 sm:p-3.5 rounded-xl bg-gradient-to-r from-amber-500/10 via-orange-500/10 to-amber-500/5 border border-amber-300/80 font-bold text-xs sm:text-sm text-amber-950 flex items-start gap-2 leading-relaxed shadow-2xs">
            <span class="leading-relaxed">${escapeHtml(para)}</span>
          </div>
        `;
      } else if (para.toLowerCase().includes('building a stronger digital future') || para.startsWith('GIGA Chain – Building')) {
        // Signature sign-off
        html += `
          <div class="mt-3.5 pt-2.5 border-t border-slate-100 flex items-center justify-between text-xs font-bold text-amber-700 italic">
            <span>${escapeHtml(para)}</span>
          </div>
        `;
      } else {
        // Normal paragraph with line breaks preserved
        const safePara = escapeHtml(para).replace(/\n/g, '<br>');
        html += `<p class="text-xs sm:text-sm text-slate-700 leading-relaxed font-normal my-2">${safePara}</p>`;
      }
    });

    return html;
  }

  function createNotificationCard(n) {
    const item = document.createElement('div');
    item.className = 'rounded-2xl bg-white border border-slate-200/90 shadow-xs hover:shadow-md transition-all overflow-hidden mb-3.5';

    const typeName = n.type || 'Network Announcement';
    const isHigh = n.priority === 'high';
    const dateStr = n.created_at
      ? new Date(n.created_at).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })
      : 'Official Update';
    const bodyFormatted = formatNotificationContent(n.title, n.message);

    item.innerHTML = `
      <!-- Card Top Header -->
      <div class="bg-gradient-to-r from-amber-50/80 via-orange-50/40 to-white px-4 sm:px-5 py-2.5 border-b border-amber-100/80 flex items-center justify-between">
        <div class="flex items-center gap-2">
          <span class="inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[11px] font-bold ${isHigh ? 'bg-rose-100 text-rose-800 border border-rose-200' : 'bg-amber-100 text-amber-900 border border-amber-200'}">
            <span class="w-1.5 h-1.5 rounded-full ${isHigh ? 'bg-rose-500' : 'bg-amber-500'} animate-pulse"></span>
            ${escapeHtml(typeName)}
          </span>
          <span class="text-[11px] font-semibold text-slate-400 hidden sm:inline">• Official Broadcast</span>
        </div>
        <span class="text-[11px] font-mono text-slate-400 font-semibold">${dateStr}</span>
      </div>

      <!-- Card Main Body -->
      <div class="p-4 sm:p-5">
        <h4 class="text-base sm:text-lg font-display font-black text-slate-900 leading-snug">
          ${escapeHtml(n.title || 'Announcement')}
        </h4>
        <div class="mt-2.5">
          ${bodyFormatted}
        </div>
      </div>
    `;
    return item;
  }

  // Load public broadcast announcements from Admin Panel
  try {
    fetch('/api/admin?action=get_public_notifications')
      .then(r => r.json())
      .then(data => {
        if (data && data.success && Array.isArray(data.notifications) && data.notifications.length > 0) {
          if (listContainer) {
            listContainer.innerHTML = '';
            data.notifications.forEach(n => {
              listContainer.appendChild(createNotificationCard(n));
            });
            if (notifBadge) notifBadge.style.opacity = '1';
          }
        }
      })
      .catch(() => { });
  } catch (e) { }

  // Global helper ready for Admin Panel integration
  window.showAdminBroadcast = function (data) {
    if (!data) return;
    if (listContainer) {
      listContainer.prepend(createNotificationCard(data));
    }
    if (notifBadge) notifBadge.style.opacity = '1';
    // Open full screen automatically on arrival
    openNotif();
  };
}

/* --------------------------------------------------------------------------
   Fixed Bottom Navigation Bar Controller (Home, Buy GIGA, Sell GIGA, Assets, About)
   -------------------------------------------------------------------------- */
function initBottomNavigation() {
  const VALID_TABS = ['home', 'buy', 'sell', 'assets', 'about'];

  window.switchDashboardTab = function (tabName, options = {}) {
    const target = VALID_TABS.includes(tabName) ? tabName : 'home';

    // Show/hide existing dashboard sections without altering DOM state or event bindings
    document.querySelectorAll('main [data-nav-tabs]').forEach((section) => {
      const allowed = (section.getAttribute('data-nav-tabs') || '').split(/\s+/).filter(Boolean);
      if (allowed.includes(target)) {
        section.classList.remove('hidden');
      } else {
        section.classList.add('hidden');
      }
    });

    // Update Bottom Nav active tab highlight
    document.querySelectorAll('#bottomNavBar [data-nav-tab]').forEach((btn) => {
      const btnTab = btn.getAttribute('data-nav-tab');
      const isActive = btnTab === target;
      btn.classList.toggle('is-active', isActive);
      if (isActive) {
        btn.setAttribute('aria-current', 'page');
      } else {
        btn.removeAttribute('aria-current');
      }
    });

    try {
      sessionStorage.setItem('giga_active_nav_tab', target);
    } catch (e) { }

    // Ensure freshly switched tab views reflect latest synced state
    if ((target === 'home' || target === 'assets') && typeof updateBalanceDisplays === 'function') {
      updateBalanceDisplays();
    }
    if (target === 'sell' && typeof window.renderPendingSellsGlobal === 'function') {
      window.renderPendingSellsGlobal();
    }
    if (target === 'assets' && typeof renderUserTransactionsTable === 'function') {
      renderUserTransactionsTable();
    }

    if (!options.skipScroll) {
      window.scrollTo(0, 0);
    }
  };

  // Determine initial tab (URL hash takes priority, else saved session tab, else 'home')
  let initialTab = 'home';
  const rawHash = (window.location.hash || '').replace('#', '').toLowerCase();
  if (VALID_TABS.includes(rawHash)) {
    initialTab = rawHash;
  } else {
    try {
      const saved = sessionStorage.getItem('giga_active_nav_tab');
      if (saved && VALID_TABS.includes(saved)) {
        initialTab = saved;
      }
    } catch (e) { }
  }

  window.switchDashboardTab(initialTab, { skipScroll: true });

  window.addEventListener('hashchange', () => {
    const h = (window.location.hash || '').replace('#', '').toLowerCase();
    if (VALID_TABS.includes(h)) {
      window.switchDashboardTab(h);
    }
  });
}

/* --------------------------------------------------------------------------
   About Us & Official Whitepaper Section Controller
   -------------------------------------------------------------------------- */
function initAboutUsModal() {
  const openBtn = document.getElementById('openAboutUsBtn');
  const modal = document.getElementById('aboutUsModal');
  const closeBtn = document.getElementById('closeAboutUsModal');
  const closeFooterBtn = document.getElementById('closeAboutUsModalBtn');
  const aboutTabBtn = document.getElementById('aboutTabBtn');
  const whitepaperTabBtn = document.getElementById('whitepaperTabBtn');
  const aboutTabContent = document.getElementById('aboutTabContent');
  const whitepaperTabContent = document.getElementById('whitepaperTabContent');

  function openModal() {
    if (typeof window.switchDashboardTab === 'function') {
      window.switchDashboardTab('about');
      return;
    }
    if (!modal) return;
    modal.classList.remove('hidden');
    modal.classList.add('flex');
    document.body.style.overflow = 'hidden';
  }

  function closeModal() {
    if (!modal) return;
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    document.body.style.overflow = '';
  }

  function switchTab(activeTab) {
    if (!aboutTabContent || !whitepaperTabContent || !aboutTabBtn || !whitepaperTabBtn) return;
    if (activeTab === 'about') {
      aboutTabContent.classList.remove('hidden');
      whitepaperTabContent.classList.add('hidden');

      aboutTabBtn.className = 'flex-1 py-2 px-4 rounded-lg font-bold text-xs sm:text-sm text-slate-900 bg-white shadow-xs transition-all cursor-pointer flex items-center justify-center gap-1.5 border border-slate-200';
      whitepaperTabBtn.className = 'flex-1 py-2 px-4 rounded-lg font-bold text-xs sm:text-sm text-slate-500 hover:text-slate-900 transition-all cursor-pointer flex items-center justify-center gap-1.5';
    } else {
      aboutTabContent.classList.add('hidden');
      whitepaperTabContent.classList.remove('hidden');

      whitepaperTabBtn.className = 'flex-1 py-2 px-4 rounded-lg font-bold text-xs sm:text-sm text-slate-900 bg-white shadow-xs transition-all cursor-pointer flex items-center justify-center gap-1.5 border border-slate-200';
      aboutTabBtn.className = 'flex-1 py-2 px-4 rounded-lg font-bold text-xs sm:text-sm text-slate-500 hover:text-slate-900 transition-all cursor-pointer flex items-center justify-center gap-1.5';
    }
  }

  if (openBtn) openBtn.addEventListener('click', openModal);
  if (closeBtn) closeBtn.addEventListener('click', closeModal);
  if (closeFooterBtn) closeFooterBtn.addEventListener('click', closeModal);

  if (aboutTabBtn) aboutTabBtn.addEventListener('click', () => switchTab('about'));
  if (whitepaperTabBtn) whitepaperTabBtn.addEventListener('click', () => switchTab('whitepaper'));

  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) closeModal();
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal && !modal.classList.contains('hidden')) {
      closeModal();
    }
  });

  // Global trigger routes cleanly to the About tab
  window.openAboutUsModal = openModal;
}

/* --------------------------------------------------------------------------
   User Profile Modal (Username, Full Name, Register Date, Email)
   -------------------------------------------------------------------------- */
function initUserProfileModal() {
  const modal = document.getElementById('userProfileModal');
  const closeBtn = document.getElementById('closeUserProfileModal');
  const closeFooterBtn = document.getElementById('closeUserProfileModalBtn');
  const welcomeTrigger = document.getElementById('welcomeUsernameContainer');
  const headerTrigger = document.getElementById('headerUsernameContainer');
  const headerUserSpan = document.getElementById('headerUsername');
  const welcomeUserSpan = document.getElementById('welcomeUsername');

  const modalUsername = document.getElementById('profileModalUsername');
  const modalName = document.getElementById('profileModalName');
  const modalEmail = document.getElementById('profileModalEmail');
  const modalRegisterDate = document.getElementById('profileModalRegisterDate');
  const avatarInitial = document.getElementById('profileAvatarInitial');
  const copyUserBtn = document.getElementById('copyProfileUsernameBtn');
  const copyEmailBtn = document.getElementById('copyProfileEmailBtn');

  function formatDate(isoStr) {
    if (!isoStr) return 'Verified Member';
    try {
      const d = new Date(isoStr);
      if (isNaN(d.getTime())) return 'Verified Member';
      return d.toLocaleDateString('en-US', {
        year: 'numeric',
        month: 'short',
        day: 'numeric'
      });
    } catch (e) {
      return 'Verified Member';
    }
  }

  function updateModalValues() {
    const uName = currentUser.username || 'GIGA000000';
    if (modalUsername) modalUsername.textContent = uName;

    // Display Name
    const fName = currentUser.fullName || currentUser.name || (currentUser.email ? currentUser.email.split('@')[0] : 'Chainviora Member');
    if (modalName) modalName.textContent = fName;

    // Avatar Initial
    if (avatarInitial) {
      const initial = (fName || uName || 'G').trim().charAt(0).toUpperCase();
      avatarInitial.textContent = initial || 'G';
    }

    // Email
    const uEmail = currentUser.email || 'member@chainviora.com';
    if (modalEmail) modalEmail.textContent = uEmail;

    // Register Date
    let regDate = currentUser.createdAt || currentUser.created_at;
    if (!regDate) {
      const savedUserJson = localStorage.getItem('gigachain_current_user');
      if (savedUserJson) {
        try {
          const parsed = JSON.parse(savedUserJson);
          regDate = parsed.createdAt || parsed.loginTime || parsed.passwordUpdated;
        } catch (e) { }
      }
    }
    if (modalRegisterDate) {
      modalRegisterDate.textContent = formatDate(regDate);
    }
  }

  window.openProfileModal = function () {
    if (!modal) return;
    updateModalValues();

    // Fetch live fresh profile details from server
    if (currentUser.email) {
      authFetch(`/api/update-balance?email=${encodeURIComponent(currentUser.email)}`)
        .then(r => r.json())
        .then(d => {
          if (d && d.success) {
            if (d.full_name) currentUser.fullName = d.full_name;
            if (d.created_at) currentUser.createdAt = d.created_at;
            if (d.username) currentUser.username = d.username;
            updateModalValues();
            localStorage.setItem('gigachain_current_user', JSON.stringify(currentUser));
          }
        })
        .catch(() => { });
    }

    modal.classList.remove('hidden');
    modal.classList.add('flex');
    document.body.style.overflow = 'hidden';
  };

  window.closeProfileModal = function () {
    if (!modal) return;
    modal.classList.add('hidden');
    modal.classList.remove('flex');
    document.body.style.overflow = '';
  };

  if (welcomeTrigger) welcomeTrigger.addEventListener('click', window.openProfileModal);
  if (welcomeUserSpan) welcomeUserSpan.addEventListener('click', (e) => {
    e.stopPropagation();
    window.openProfileModal();
  });
  if (headerTrigger) headerTrigger.addEventListener('click', (e) => {
    if (e.target.closest('#copyUsernameBtn')) return;
    window.openProfileModal();
  });
  if (headerUserSpan) headerUserSpan.addEventListener('click', (e) => {
    e.stopPropagation();
    window.openProfileModal();
  });

  if (closeBtn) closeBtn.addEventListener('click', window.closeProfileModal);
  if (closeFooterBtn) closeFooterBtn.addEventListener('click', window.closeProfileModal);

  if (modal) {
    modal.addEventListener('click', (e) => {
      if (e.target === modal) window.closeProfileModal();
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modal && !modal.classList.contains('hidden')) {
      window.closeProfileModal();
    }
  });

  // Copy Username in modal
  if (copyUserBtn) {
    copyUserBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const txt = modalUsername ? modalUsername.textContent : currentUser.username;
      navigator.clipboard.writeText(txt).then(() => {
        showToast('Username copied to clipboard! 📋', 'success');
      });
    });
  }

  // Copy Email in modal
  if (copyEmailBtn) {
    copyEmailBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const txt = modalEmail ? modalEmail.textContent : currentUser.email;
      navigator.clipboard.writeText(txt).then(() => {
        showToast('Email address copied to clipboard! 📋', 'success');
      });
    });
  }
}




