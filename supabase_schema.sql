-- ==============================================================================
-- CHAINVIORA / GIGACHAIN - Hardened Supabase Database Schema (Strict RLS)
-- ==============================================================================

-- ============================================================
-- 1. PROFILES TABLE (User accounts + server-authoritative balances)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.profiles (
  id uuid REFERENCES auth.users ON DELETE CASCADE PRIMARY KEY,
  full_name text,
  username text,
  email text,
  wallet_address text DEFAULT '0x71C8A6987C2188B6Fa08779a1F04bE1049b4b9C3',

  usdt_balance numeric(18, 2) DEFAULT 0.00,
  giga_balance numeric(18, 4) DEFAULT 0.0000,
  lifetime_profit numeric(18, 2) DEFAULT 0.00,
  last_updated timestamp with time zone DEFAULT now(),

  deposit_address text DEFAULT null,
  deposit_address_currency text DEFAULT null,
  deposit_addresses jsonb DEFAULT '{}'::jsonb,
  deposit_payments jsonb DEFAULT '{}'::jsonb,

  referral_code text DEFAULT null,
  referred_by text DEFAULT null,
  referral_bonus_earned numeric(18, 2) DEFAULT 0.00,

  created_at timestamp with time zone DEFAULT timezone('utc', now()) NOT NULL
);

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own profile" ON public.profiles;
DROP POLICY IF EXISTS "Users can update own profile" ON public.profiles;
DROP POLICY IF EXISTS "Service role full access" ON public.profiles;
DROP POLICY IF EXISTS "Authenticated users read own profile" ON public.profiles;
DROP POLICY IF EXISTS "Service role only full profiles access" ON public.profiles;

-- Zero anon access; authenticated users may ONLY read their own profile; ONLY service_role can mutate
CREATE POLICY "Authenticated users read own profile"
  ON public.profiles FOR SELECT TO authenticated
  USING (auth.uid() = id);

CREATE POLICY "Service role only full profiles access"
  ON public.profiles FOR ALL TO service_role
  USING (true) WITH CHECK (true);

-- ============================================================
-- 2. AUTO-CREATE PROFILE ON SIGNUP (Trigger)
-- ============================================================
CREATE OR REPLACE FUNCTION public.handle_new_user()
RETURNS trigger AS $$
BEGIN
  INSERT INTO public.profiles (id, full_name, email, username, referral_code)
  VALUES (
    new.id,
    COALESCE(new.raw_user_meta_data->>'full_name', 'Chainviora Member'),
    new.email,
    COALESCE(new.raw_user_meta_data->>'username', 'GIGA' || LPAD(FLOOR(RANDOM() * 900000 + 100000)::text, 6, '0')),
    COALESCE(new.raw_user_meta_data->>'referral_code', FLOOR(RANDOM() * 900000 + 100000)::text)
  )
  ON CONFLICT (id) DO UPDATE SET
    username = COALESCE(public.profiles.username, EXCLUDED.username),
    referral_code = COALESCE(public.profiles.referral_code, EXCLUDED.referral_code);
  RETURN new;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER;

DROP TRIGGER IF EXISTS on_auth_user_created ON auth.users;
CREATE TRIGGER on_auth_user_created
  AFTER INSERT ON auth.users
  FOR EACH ROW EXECUTE PROCEDURE public.handle_new_user();

-- ============================================================
-- 3. TRANSACTIONS TABLE (Server-written ledger only)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.transactions (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id uuid REFERENCES public.profiles(id) ON DELETE CASCADE NOT NULL,
  type text NOT NULL,
  amount_usdt numeric(18, 2) DEFAULT 0.00,
  amount_giga numeric(18, 4) DEFAULT 0.0000,
  order_id text DEFAULT null,
  status text DEFAULT 'completed',
  notes text DEFAULT null,
  tx_hash text DEFAULT null,
  asset text DEFAULT null,
  created_at timestamp with time zone DEFAULT timezone('utc', now()) NOT NULL
);

ALTER TABLE public.transactions ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view own transactions" ON public.transactions;
DROP POLICY IF EXISTS "Service role full access transactions" ON public.transactions;
DROP POLICY IF EXISTS "Authenticated users read own transactions" ON public.transactions;
DROP POLICY IF EXISTS "Service role only full transactions access" ON public.transactions;

-- Zero anon access; authenticated users see only their own non-config transactions
CREATE POLICY "Authenticated users read own transactions"
  ON public.transactions FOR SELECT TO authenticated
  USING (auth.uid() = user_id AND type <> 'admin_config');

CREATE POLICY "Service role only full transactions access"
  ON public.transactions FOR ALL TO service_role
  USING (true) WITH CHECK (true);

CREATE UNIQUE INDEX IF NOT EXISTS idx_unique_deposit_tx_hash
  ON public.transactions (tx_hash)
  WHERE type = 'deposit';

-- ============================================================
-- 4. STAKES TABLE
-- ============================================================
CREATE TABLE IF NOT EXISTS public.stakes (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id uuid REFERENCES public.profiles(id) ON DELETE CASCADE NOT NULL,
  amount_giga numeric(18, 4) NOT NULL,
  apy_rate numeric(5, 2) DEFAULT 18.5,
  daily_yield numeric(18, 4) NOT NULL,
  staked_at timestamp with time zone DEFAULT timezone('utc', now()) NOT NULL,
  status text DEFAULT 'active' CHECK (status IN ('active', 'unstaked'))
);

ALTER TABLE public.stakes ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users can view and create own stakes" ON public.stakes;
DROP POLICY IF EXISTS "Authenticated users read own stakes" ON public.stakes;
DROP POLICY IF EXISTS "Service role only full stakes access" ON public.stakes;

CREATE POLICY "Authenticated users read own stakes"
  ON public.stakes FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "Service role only full stakes access"
  ON public.stakes FOR ALL TO service_role
  USING (true) WITH CHECK (true);

-- ============================================================
-- 5. REFERRALS TABLE (Private — Service role only)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.referrals (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  referrer_code text NOT NULL,
  referred_email text NOT NULL UNIQUE,
  referred_username text,
  deposit_amount numeric(18, 2) DEFAULT 0.00,
  bonus_awarded boolean DEFAULT false,
  bonus_amount numeric(18, 2) DEFAULT 0.00,
  created_at timestamp with time zone DEFAULT timezone('utc', now()) NOT NULL,
  updated_at timestamp with time zone DEFAULT timezone('utc', now()) NOT NULL
);

ALTER TABLE public.referrals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Anyone can view referrals" ON public.referrals;
DROP POLICY IF EXISTS "Service role full access referrals" ON public.referrals;
DROP POLICY IF EXISTS "Service role only full referrals access" ON public.referrals;

CREATE POLICY "Service role only full referrals access"
  ON public.referrals FOR ALL TO service_role
  USING (true) WITH CHECK (true);

-- ============================================================
-- 6. MARKETPLACE ORDERS TABLE (Service role writes only)
-- ============================================================
CREATE TABLE IF NOT EXISTS public.marketplace_orders (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  order_id text UNIQUE NOT NULL,
  sell_order_code text NOT NULL,
  seller_id uuid REFERENCES public.profiles(id) ON DELETE CASCADE,
  seller_email text NOT NULL,
  seller_username text,
  amount numeric(18, 4) DEFAULT 1.0000,
  unit_price numeric(18, 2) DEFAULT 30.00,
  profit_amount numeric(18, 2) DEFAULT 50.00,
  matched_buyers int DEFAULT 0,
  required_buyers int DEFAULT 2,
  buyer_ids jsonb DEFAULT '[]'::jsonb,
  status text DEFAULT 'pending',
  created_at timestamp with time zone DEFAULT timezone('utc', now()) NOT NULL,
  completed_at timestamp with time zone DEFAULT null
);

ALTER TABLE public.marketplace_orders ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Anyone can view marketplace orders" ON public.marketplace_orders;
DROP POLICY IF EXISTS "Service role full access marketplace orders" ON public.marketplace_orders;
DROP POLICY IF EXISTS "Authenticated users read own marketplace orders" ON public.marketplace_orders;
DROP POLICY IF EXISTS "Service role only full marketplace orders access" ON public.marketplace_orders;

CREATE POLICY "Authenticated users read own marketplace orders"
  ON public.marketplace_orders FOR SELECT TO authenticated
  USING (auth.uid() = seller_id);

CREATE POLICY "Service role only full marketplace orders access"
  ON public.marketplace_orders FOR ALL TO service_role
  USING (true) WITH CHECK (true);

-- ============================================================
-- 7. ISOLATED SERVER-ONLY ADMIN SETTINGS & AUDIT LOGS
-- ============================================================
CREATE TABLE IF NOT EXISTS public.admin_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamp with time zone DEFAULT timezone('utc', now()) NOT NULL
);

ALTER TABLE public.admin_settings ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role only admin settings" ON public.admin_settings;
CREATE POLICY "Service role only admin settings"
  ON public.admin_settings FOR ALL TO service_role
  USING (true) WITH CHECK (true);

CREATE TABLE IF NOT EXISTS public.admin_audit_logs (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  actor text NOT NULL,
  action text NOT NULL,
  ip_address text,
  target_id text,
  details jsonb DEFAULT '{}'::jsonb,
  created_at timestamp with time zone DEFAULT timezone('utc', now()) NOT NULL
);

ALTER TABLE public.admin_audit_logs ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role only admin audit logs" ON public.admin_audit_logs;
CREATE POLICY "Service role only admin audit logs"
  ON public.admin_audit_logs FOR ALL TO service_role
  USING (true) WITH CHECK (true);
