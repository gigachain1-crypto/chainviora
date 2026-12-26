/* ==============================================================================
   GIGACHAIN - Supabase Client Configuration & Web3 Auth Services
   (With 100% Reliable Server Proxy Fallbacks for Jio / CDN Blocks)
   ============================================================================== */

const SUPABASE_URL = 'https://bhcddgzlzyzovecccmrj.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_HwMEDaihTWj54hP1s90VDA_ndMsJnJY';

let supabaseClient = null;

function getSupabaseClient() {
  if (supabaseClient) return supabaseClient;
  if (window.supabase && typeof window.supabase.createClient === 'function') {
    supabaseClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
    console.log('✅ Gigachain Supabase Client Connected Successfully');
    return supabaseClient;
  }
  return null;
}

getSupabaseClient();

function saveAuthSession(session, user) {
  try {
    if (session && session.access_token) {
      localStorage.setItem('giga_access_token', session.access_token);
      if (session.refresh_token) {
        localStorage.setItem('giga_refresh_token', session.refresh_token);
      }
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

function getStoredAccessToken() {
  try {
    const direct = localStorage.getItem('giga_access_token');
    if (direct) return direct;
    const sbRaw = localStorage.getItem('sb-bhcddgzlzyzovecccmrj-auth-token');
    if (sbRaw) {
      const parsed = JSON.parse(sbRaw);
      if (parsed && parsed.access_token) return parsed.access_token;
    }
  } catch (e) { }
  return null;
}

function clearAuthSession() {
  try {
    localStorage.removeItem('giga_access_token');
    localStorage.removeItem('giga_refresh_token');
    localStorage.removeItem('giga_token_expires_at');
    localStorage.removeItem('supabase_user_id');
    localStorage.removeItem('gigachain_current_user');
    localStorage.removeItem('gigachain_username');
  } catch (e) { }
}

// ------------------------------------------------------------------------------
// Auth Helper Functions
// ------------------------------------------------------------------------------

async function signUpUser(email, password, fullName, username, referralCode) {
  const cleanEmail = (email || '').trim().toLowerCase();
  const client = getSupabaseClient();
  const uname = username || ('GIGA' + Math.floor(100000 + Math.random() * 900000));
  const rcode = referralCode || Math.floor(100000 + Math.random() * 900000).toString();

  if (client) {
    try {
      const { data, error } = await client.auth.signUp({
        email: cleanEmail,
        password: password,
        options: {
          data: {
            full_name: (fullName || 'Gigachain Member').trim(),
            username: uname,
            referral_code: rcode
          }
        }
      });
      if (error) throw error;
      if (!data?.session && data?.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
        throw new Error('User already registered');
      }
      saveAuthSession(data.session, data.user);
      return data;
    } catch (e) {
      const msg = (e.message || '').toLowerCase();
      if (msg.includes('already registered') || msg.includes('already exists')) {
        throw e;
      }
      console.warn('Supabase JS signUp notice, trying REST API:', e.message);
    }
  }

  const res = await fetch(`${SUPABASE_URL}/auth/v1/signup`, {
    method: 'POST',
    headers: {
      'apikey': SUPABASE_ANON_KEY,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      email: cleanEmail,
      password: password,
      data: {
        full_name: (fullName || 'Gigachain Member').trim(),
        username: uname,
        referral_code: rcode
      }
    })
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error_description || data.msg || data.message || 'Registration failed');
  }
  const signedUser = data.user || data;
  if (!data.access_token && signedUser && Array.isArray(signedUser.identities) && signedUser.identities.length === 0) {
    throw new Error('User already registered');
  }
  const sess = data.access_token ? data : null;
  saveAuthSession(sess, signedUser);
  return { user: signedUser, session: sess };
}

async function signInUser(email, password) {
  const cleanEmail = (email || '').trim().toLowerCase();
  const client = getSupabaseClient();

  if (client) {
    try {
      const signInPromise = client.auth.signInWithPassword({
        email: cleanEmail,
        password: password
      });
      const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Direct Supabase signIn timed out')), 6000)
      );
      const { data, error } = await Promise.race([signInPromise, timeoutPromise]);
      if (!error && data && data.user) {
        saveAuthSession(data.session, data.user);
        return data;
      }
      if (error) {
        const errMsg = (error.message || '').toLowerCase();
        if (errMsg.includes('invalid login') || errMsg.includes('invalid_credentials')) {
          throw error;
        }
      }
    } catch (e) {
      const errMsg = (e.message || '').toLowerCase();
      if (errMsg.includes('invalid login') || errMsg.includes('invalid_credentials')) {
        throw e;
      }
      console.warn('Supabase JS signIn notice, trying server login proxy:', e.message);
    }
  }

  const proxyRes = await fetch('/api/confirm-email', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      action: 'login',
      email: cleanEmail,
      password: password
    })
  });
  const proxyData = await proxyRes.json();
  if (!proxyRes.ok || !proxyData.success) {
    throw new Error(proxyData.error || proxyData.message || 'Invalid login credentials');
  }

  saveAuthSession(proxyData.session, proxyData.user);

  if (client && proxyData.session?.access_token && proxyData.session?.refresh_token) {
    Promise.race([
      client.auth.setSession({
        access_token: proxyData.session.access_token,
        refresh_token: proxyData.session.refresh_token
      }),
      new Promise((resolve) => setTimeout(resolve, 2500))
    ]).catch(() => { });
  }

  return {
    user: proxyData.user,
    session: proxyData.session,
    profile: proxyData.profile || null
  };
}

async function signOutUser() {
  const client = getSupabaseClient();
  if (client) {
    try {
      await client.auth.signOut();
    } catch (e) { }
  }
  clearAuthSession();
}

async function getCurrentUser() {
  const client = getSupabaseClient();
  if (client) {
    try {
      const { data: { session } } = await client.auth.getSession();
      if (session) {
        saveAuthSession(session, session.user);
        return session.user;
      }
    } catch (e) { }
  }
  const saved = localStorage.getItem('gigachain_current_user');
  return saved ? JSON.parse(saved) : null;
}

async function fetchUserProfile(userId) {
  const client = getSupabaseClient();
  if (client) {
    try {
      const { data, error } = await client
        .from('profiles')
        .select('*')
        .eq('id', userId)
        .maybeSingle();
      if (!error && data) return data;
    } catch (e) { }
  }
  return null;
}

async function fetchProfileByEmail() {
  // Profile lookups are served securely via authenticated backend APIs (/api/update-balance)
  return null;
}

window.gigachainAuth = {
  client: supabaseClient,
  signUp: signUpUser,
  signIn: signInUser,
  signOut: signOutUser,
  getUser: getCurrentUser,
  getProfile: fetchUserProfile,
  getProfileByEmail: fetchProfileByEmail,
  saveSession: saveAuthSession,
  getAccessToken: getStoredAccessToken,
  clearSession: clearAuthSession
};
