-- FleetMatch - Phase 1 Foundation DDL (PostgreSQL 17.2 + PostGIS 3.5)
-- Synchronized with Constitution v1.3.0 & Round 3 Convergence Audit.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE SCHEMA IF NOT EXISTS core_auth;
CREATE SCHEMA IF NOT EXISTS core_pii;
CREATE SCHEMA IF NOT EXISTS div_fleet;
CREATE SCHEMA IF NOT EXISTS div_trust;
CREATE SCHEMA IF NOT EXISTS div_freight;
CREATE SCHEMA IF NOT EXISTS div_compliance;
CREATE SCHEMA IF NOT EXISTS core_exec;
CREATE SCHEMA IF NOT EXISTS core_ledger;
CREATE SCHEMA IF NOT EXISTS telemetry;

-- Roles: non-superuser API runtime (FORCE RLS enforced) + BYPASSRLS directly on worker login role
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_runtime') THEN
    CREATE ROLE app_runtime NOINHERIT NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_platform_worker') THEN
    CREATE ROLE app_platform_worker NOINHERIT BYPASSRLS NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fleetmatch_api') THEN
    CREATE ROLE fleetmatch_api LOGIN PASSWORD 'dev_api_pass' IN ROLE app_runtime;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fleetmatch_worker') THEN
    CREATE ROLE fleetmatch_worker LOGIN PASSWORD 'dev_worker_pass' BYPASSRLS IN ROLE app_platform_worker;
  END IF;
END
$$;

ALTER ROLE app_runtime SET lock_timeout = '2000ms';
ALTER ROLE fleetmatch_api SET lock_timeout = '2000ms';
ALTER ROLE app_platform_worker SET lock_timeout = '2000ms';
ALTER ROLE fleetmatch_worker SET lock_timeout = '2000ms';

CREATE OR REPLACE FUNCTION core_auth.touch_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

-- Fail-loud tenant resolver for PgBouncer transaction pooling (prepare: false)
-- Using missing_ok=true handles BOTH unset GUC (NULL) and pooled reset GUC ('') deterministically with SQLSTATE 22023.
CREATE OR REPLACE FUNCTION core_auth.require_tenant_id() RETURNS uuid
LANGUAGE plpgsql STABLE SECURITY INVOKER AS $$
DECLARE
  v text := current_setting('app.tenant_id', true);
BEGIN
  IF v IS NULL OR btrim(v) = '' THEN
    RAISE EXCEPTION 'RLS_CONTEXT_MISSING: app.tenant_id must be set via set_config inside explicit tx' USING ERRCODE = '22023';
  END IF;
  RETURN v::uuid;
END;
$$;

-- ============================================================================
-- 1. CORE_AUTH (Level 0): Orgs, Better-Auth, Verifications, Idempotency, Flags & Outbox
-- ============================================================================
CREATE TABLE core_auth.organizations (
  org_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_type text NOT NULL CHECK (org_type IN ('SHIPPER', 'CARRIER', 'BROKER_3PL', 'PLATFORM')),
  jurisdiction_code char(2) NOT NULL DEFAULT 'IN',
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  created_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO core_auth.organizations (org_id, org_type, jurisdiction_code, status)
VALUES ('00000000-0000-7000-8000-000000000000', 'PLATFORM', 'IN', 'ACTIVE')
ON CONFLICT (org_id) DO NOTHING;

CREATE OR REPLACE FUNCTION core_auth.is_platform_ops() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core_auth AS $$
  SELECT EXISTS (
    SELECT 1 FROM core_auth.organizations o
    WHERE o.org_id = core_auth.require_tenant_id()
      AND o.org_type = 'PLATFORM'
      AND o.status = 'ACTIVE'
  );
$$;

CREATE OR REPLACE FUNCTION core_auth.is_carrier_or_3pl() RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core_auth AS $$
  SELECT EXISTS (
    SELECT 1 FROM core_auth.organizations o
    WHERE o.org_id = core_auth.require_tenant_id()
      AND o.org_type IN ('CARRIER', 'BROKER_3PL')
      AND o.status = 'ACTIVE'
  );
$$;

ALTER TABLE core_auth.organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_auth.organizations FORCE ROW LEVEL SECURITY;
-- Strictly FOR SELECT (INSERT/UPDATE revoked from app_runtime preventing org_type='PLATFORM' escalation)
CREATE POLICY rls_orgs_read ON core_auth.organizations FOR SELECT
  USING (org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

CREATE TABLE core_auth.users (
  user_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES core_auth.organizations(org_id),
  subject_pseudonym_id uuid NOT NULL UNIQUE,
  role text NOT NULL CHECK (role IN ('ADMIN', 'DISPATCHER', 'FINANCE', 'DRIVER', 'OPS_ADMIN')),
  auth_provider_sub text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'LOCKED')),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE core_auth.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_auth.users FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_users_org ON core_auth.users
  USING (org_id = core_auth.require_tenant_id());

CREATE TABLE core_auth.accounts (
  account_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES core_auth.users(user_id),
  provider_id text NOT NULL,
  credential_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE core_auth.accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_auth.accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_auth_accounts_tenant ON core_auth.accounts
  USING (tenant_id = core_auth.require_tenant_id());

CREATE TABLE core_auth.sessions (
  session_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  user_id uuid NOT NULL REFERENCES core_auth.users(user_id),
  token_hash char(64) NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE core_auth.sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_auth.sessions FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_sessions_tenant ON core_auth.sessions
  USING (tenant_id = core_auth.require_tenant_id());

CREATE TABLE core_auth.verifications (
  verification_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('DRIVER_SIM_OTP', 'HANDOFF_OTP', 'LOGIN_OTP')),
  target_pseudonym_id uuid NOT NULL,
  otp_hmac_hash char(64) NOT NULL,
  failed_attempts smallint NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE core_auth.verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_auth.verifications FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_verifications_tenant ON core_auth.verifications
  USING (tenant_id = core_auth.require_tenant_id());

-- SECURITY DEFINER auth lookups prior to app.tenant_id binding
CREATE OR REPLACE FUNCTION core_auth.resolve_session_by_token(p_token_hash char(64))
RETURNS TABLE (session_id uuid, tenant_id uuid, user_id uuid, role text, expires_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core_auth AS $$
  SELECT s.session_id, s.tenant_id, u.user_id, u.role, s.expires_at
  FROM core_auth.sessions s
  JOIN core_auth.users u ON u.user_id = s.user_id
  WHERE s.token_hash = p_token_hash AND s.expires_at > now() AND u.status = 'ACTIVE';
$$;

CREATE OR REPLACE FUNCTION core_auth.resolve_user_for_login(p_auth_sub text)
RETURNS TABLE (user_id uuid, org_id uuid, role text, credential_hash text, org_status text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core_auth AS $$
  SELECT u.user_id, u.org_id, u.role, a.credential_hash, o.status AS org_status
  FROM core_auth.users u
  JOIN core_auth.organizations o ON o.org_id = u.org_id
  LEFT JOIN core_auth.accounts a ON a.user_id = u.user_id
  WHERE u.auth_provider_sub = p_auth_sub AND u.status = 'ACTIVE';
$$;

CREATE OR REPLACE FUNCTION core_auth.onboard_organization(
  p_org_type text,
  p_jurisdiction_code char(2),
  p_admin_subject_pseudonym_id uuid,
  p_admin_auth_sub text,
  p_credential_hash text
)
RETURNS TABLE (org_id uuid, user_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core_auth AS $$
DECLARE
  v_org_id uuid := gen_random_uuid();
  v_user_id uuid := gen_random_uuid();
BEGIN
  IF p_org_type NOT IN ('SHIPPER', 'CARRIER', 'BROKER_3PL') THEN
    RAISE EXCEPTION 'FORBIDDEN_ORG_TYPE: self-onboarding cannot create PLATFORM org';
  END IF;
  INSERT INTO core_auth.organizations (org_id, org_type, jurisdiction_code, status)
  VALUES (v_org_id, p_org_type, p_jurisdiction_code, 'ACTIVE');

  INSERT INTO core_auth.users (user_id, org_id, subject_pseudonym_id, role, auth_provider_sub, status)
  VALUES (v_user_id, v_org_id, p_admin_subject_pseudonym_id, 'ADMIN', p_admin_auth_sub, 'ACTIVE');

  INSERT INTO core_auth.accounts (tenant_id, user_id, provider_id, credential_hash)
  VALUES (v_org_id, v_user_id, 'credential', p_credential_hash);

  RETURN QUERY SELECT v_org_id, v_user_id;
END;
$$;

CREATE OR REPLACE FUNCTION core_auth.create_auth_session(
  p_tenant_id uuid,
  p_user_id uuid,
  p_token_hash char(64),
  p_expires_at timestamptz
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core_auth AS $$
DECLARE
  v_session_id uuid := gen_random_uuid();
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM core_auth.users u
    JOIN core_auth.organizations o ON o.org_id = u.org_id
    WHERE u.user_id = p_user_id AND u.org_id = p_tenant_id AND u.status = 'ACTIVE' AND o.status = 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'INVALID_SESSION_PRINCIPAL';
  END IF;
  INSERT INTO core_auth.sessions (session_id, tenant_id, user_id, token_hash, expires_at)
  VALUES (v_session_id, p_tenant_id, p_user_id, p_token_hash, p_expires_at);
  RETURN v_session_id;
END;
$$;

CREATE OR REPLACE FUNCTION core_auth.issue_verification_otp(
  p_org_id uuid,
  p_purpose text,
  p_target_pseudonym_id uuid,
  p_otp_hmac char(64),
  p_ttl_sec integer DEFAULT 300
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core_auth AS $$
DECLARE
  v_id uuid := gen_random_uuid();
  v_ttl integer := LEAST(GREATEST(p_ttl_sec, 60), 900);
BEGIN
  IF p_purpose NOT IN ('DRIVER_SIM_OTP', 'HANDOFF_OTP', 'LOGIN_OTP') THEN
    RAISE EXCEPTION 'INVALID_OTP_PURPOSE';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core_auth.organizations o WHERE o.org_id = p_org_id AND o.status = 'ACTIVE') THEN
    RAISE EXCEPTION 'ORG_INACTIVE_OR_MISSING';
  END IF;
  INSERT INTO core_auth.verifications (verification_id, tenant_id, purpose, target_pseudonym_id, otp_hmac_hash, expires_at)
  VALUES (v_id, p_org_id, p_purpose, p_target_pseudonym_id, lower(p_otp_hmac), now() + make_interval(secs => v_ttl));
  RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION core_auth.verify_verification_otp(
  p_org_id uuid,
  p_purpose text,
  p_target_pseudonym_id uuid,
  p_otp_hmac char(64)
)
RETURNS TABLE (outcome text, verification_id uuid, remaining_attempts smallint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core_auth AS $$
DECLARE
  v_rec core_auth.verifications%ROWTYPE;
BEGIN
  SELECT * INTO v_rec
  FROM core_auth.verifications
  WHERE tenant_id = p_org_id
    AND purpose = p_purpose
    AND target_pseudonym_id = p_target_pseudonym_id
    AND consumed_at IS NULL
  ORDER BY created_at DESC
  LIMIT 1
  FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::uuid, 0::smallint;
    RETURN;
  END IF;
  IF v_rec.expires_at < now() THEN
    RETURN QUERY SELECT 'EXPIRED'::text, v_rec.verification_id, 0::smallint;
    RETURN;
  END IF;
  IF v_rec.failed_attempts >= 5 THEN
    RETURN QUERY SELECT 'OTP_LOCKED'::text, v_rec.verification_id, 0::smallint;
    RETURN;
  END IF;
  IF v_rec.otp_hmac_hash <> lower(p_otp_hmac) THEN
    UPDATE core_auth.verifications
    SET failed_attempts = failed_attempts + 1
    WHERE core_auth.verifications.verification_id = v_rec.verification_id
    RETURNING core_auth.verifications.failed_attempts INTO v_rec.failed_attempts;
    RETURN QUERY SELECT
      CASE WHEN v_rec.failed_attempts >= 5 THEN 'OTP_LOCKED' ELSE 'INVALID_OTP' END,
      v_rec.verification_id,
      GREATEST(0, 5 - v_rec.failed_attempts)::smallint;
    RETURN;
  END IF;

  UPDATE core_auth.verifications SET consumed_at = now() WHERE core_auth.verifications.verification_id = v_rec.verification_id;
  RETURN QUERY SELECT 'VERIFIED'::text, v_rec.verification_id, 5::smallint;
END;
$$;

CREATE TABLE core_auth.idempotency_keys (
  tenant_id uuid NOT NULL,
  idempotency_key uuid NOT NULL,
  request_body_sha256 char(64) NOT NULL,
  response_status smallint NOT NULL,
  response_body jsonb NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '72 hours'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, idempotency_key)
);
ALTER TABLE core_auth.idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_auth.idempotency_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_idem_tenant ON core_auth.idempotency_keys
  USING (tenant_id = core_auth.require_tenant_id());

CREATE TABLE core_auth.feature_flags (
  flag_key text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  config_json jsonb NOT NULL DEFAULT '{}'::jsonb,
  config_hash char(64) NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER trg_feature_flags_touch BEFORE UPDATE ON core_auth.feature_flags
  FOR EACH ROW EXECUTE FUNCTION core_auth.touch_updated_at();

INSERT INTO core_auth.feature_flags (flag_key, enabled, config_json, config_hash)
VALUES ('flag_ewb_shipto_mandatory', false, '{"blocked_codes":["5002","2323","2325","3039"]}'::jsonb,
        'aa6560bc8cd3f337b493a27d994d969cafb8617d497c5de529dcef57fb6369d1')
ON CONFLICT (flag_key) DO NOTHING;

CREATE TABLE core_auth.domain_outbox (
  outbox_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  event_id uuid NOT NULL UNIQUE,
  event_type text NOT NULL,
  schema_version integer NOT NULL DEFAULT 1,
  partition_key text NOT NULL,
  entity_seq bigint NOT NULL,
  traceparent text NOT NULL,
  tracestate text NOT NULL DEFAULT 'fm=phase1',
  root_trace_id char(32) NOT NULL,
  command_id uuid NOT NULL,
  producer_module text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PUBLISHED', 'DLQ')),
  next_retry_at timestamptz NOT NULL DEFAULT now(),
  retry_count integer NOT NULL DEFAULT 0,
  last_error text,
  published_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_outbox_pending ON core_auth.domain_outbox (next_retry_at) WHERE status = 'PENDING';
ALTER TABLE core_auth.domain_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_auth.domain_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_outbox_read ON core_auth.domain_outbox FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_outbox_insert ON core_auth.domain_outbox FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id());

CREATE TABLE core_auth.outbox_dlq (
  dlq_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  outbox_id uuid NOT NULL REFERENCES core_auth.domain_outbox(outbox_id),
  partition_key text NOT NULL UNIQUE,
  failure_reason text NOT NULL,
  quarantined_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE core_auth.outbox_dlq ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_auth.outbox_dlq FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_outbox_dlq_ops ON core_auth.outbox_dlq FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

-- ============================================================================
-- 2. CORE_PII (Level 0): Per-Retention-Tier DEK Vault & O(1) Crypto-Shredding
-- ============================================================================
CREATE TABLE core_pii.subject_deks (
  dek_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  subject_pseudonym_id uuid NOT NULL,
  retention_tier text NOT NULL CHECK (retention_tier IN ('OPERATIONAL_ERASABLE', 'CGST_72M', 'LEGAL_HOLD')),
  wrapped_dek bytea,
  structural_hash char(64) NOT NULL,
  shredded_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (subject_pseudonym_id, retention_tier)
);
ALTER TABLE core_pii.subject_deks ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_pii.subject_deks FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_subject_deks_tenant ON core_pii.subject_deks
  USING (tenant_id = core_auth.require_tenant_id());

CREATE TABLE core_pii.pii_vault (
  vault_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dek_id uuid NOT NULL REFERENCES core_pii.subject_deks(dek_id),
  subject_pseudonym_id uuid NOT NULL,
  tenant_id uuid NOT NULL,
  field_type text NOT NULL CHECK (field_type IN (
    'LEGAL_NAME', 'PHONE', 'PAN', 'GSTIN', 'DL_NO', 'DOB',
    'BANK_ACCT', 'EMAIL', 'SELFIE', 'AADHAAR', 'ANPR_MEDIA', 'GPS_TRACE_DEK'
  )),
  ciphertext bytea,
  masked_display text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_pii_vault_subject ON core_pii.pii_vault (subject_pseudonym_id, field_type);
ALTER TABLE core_pii.pii_vault ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_pii.pii_vault FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_pii_vault_tenant ON core_pii.pii_vault
  USING (tenant_id = core_auth.require_tenant_id());

-- ============================================================================
-- 3. DIV_FLEET (Level 1): Carrier Profiles, Vehicles, Drivers & 48h Bank Lock
-- ============================================================================
CREATE TABLE div_fleet.carrier_profiles (
  carrier_org_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  is_gta boolean NOT NULL DEFAULT true,
  aato_gt_5cr boolean NOT NULL DEFAULT false,
  owned_vehicles_count integer NOT NULL DEFAULT 1 CHECK (owned_vehicles_count >= 0),
  sec393_4_declared boolean NOT NULL DEFAULT false,
  pa_cpv_verified boolean NOT NULL DEFAULT false,
  pa_sub_merchant_id text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_carrier_profile_tenant CHECK (tenant_id = carrier_org_id),
  CONSTRAINT chk_sec393_4_vehicle_limit CHECK (NOT sec393_4_declared OR owned_vehicles_count <= 10)
);
CREATE TRIGGER trg_carrier_profiles_touch BEFORE UPDATE ON div_fleet.carrier_profiles
  FOR EACH ROW EXECUTE FUNCTION core_auth.touch_updated_at();
ALTER TABLE div_fleet.carrier_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_fleet.carrier_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_carrier_profiles_tenant ON div_fleet.carrier_profiles
  USING (tenant_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

CREATE TABLE div_fleet.vehicles (
  vehicle_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  carrier_org_id uuid NOT NULL,
  reg_number text NOT NULL UNIQUE,
  vehicle_profile text NOT NULL,
  payload_capacity_kg integer NOT NULL CHECK (payload_capacity_kg > 0),
  availability_status text NOT NULL DEFAULT 'AVAILABLE' CHECK (availability_status IN ('AVAILABLE', 'MAINTENANCE', 'SUSPENDED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_vehicle_tenant CHECK (tenant_id = carrier_org_id)
);
CREATE TRIGGER trg_vehicles_touch BEFORE UPDATE ON div_fleet.vehicles
  FOR EACH ROW EXECUTE FUNCTION core_auth.touch_updated_at();
ALTER TABLE div_fleet.vehicles ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_fleet.vehicles FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_vehicles_tenant ON div_fleet.vehicles
  USING (tenant_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

CREATE TABLE div_fleet.drivers (
  driver_pseudonym_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  carrier_org_id uuid NOT NULL,
  phone_verified_at timestamptz,
  device_pubkey_ed25519 text,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'SUSPENDED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_driver_tenant CHECK (tenant_id = carrier_org_id)
);
ALTER TABLE div_fleet.drivers ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_fleet.drivers FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_drivers_tenant ON div_fleet.drivers
  USING (tenant_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

CREATE TABLE div_fleet.payee_bank_accounts (
  bank_account_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  carrier_org_id uuid NOT NULL,
  vault_acct_ref uuid NOT NULL,
  ifsc_code char(11) NOT NULL,
  penny_drop_verified boolean NOT NULL DEFAULT false,
  cooldown_until_utc timestamptz NOT NULL DEFAULT (now() + interval '48 hours'),
  ops_approved_by uuid,
  ops_approved_at timestamptz,
  is_primary boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_bank_tenant CHECK (tenant_id = carrier_org_id)
);

-- Enforce tamper-proof 48h bank lock defaults on INSERT (carriers cannot pre-approve or backdate)
CREATE OR REPLACE FUNCTION div_fleet.enforce_payee_bank_lock_insert() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.ops_approved_by := NULL;
  NEW.ops_approved_at := NULL;
  NEW.penny_drop_verified := false;
  NEW.cooldown_until_utc := now() + interval '48 hours';
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_payee_bank_insert_lock BEFORE INSERT ON div_fleet.payee_bank_accounts
  FOR EACH ROW EXECUTE FUNCTION div_fleet.enforce_payee_bank_lock_insert();

ALTER TABLE div_fleet.payee_bank_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_fleet.payee_bank_accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_payee_bank_read ON div_fleet.payee_bank_accounts FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_payee_bank_owner_insert ON div_fleet.payee_bank_accounts FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id() AND carrier_org_id = core_auth.require_tenant_id());
-- Strictly Platform Ops can approve/verify bank accounts on UPDATE (zero carrier bypass!)
CREATE POLICY rls_payee_bank_ops_update ON div_fleet.payee_bank_accounts FOR UPDATE
  USING (core_auth.is_platform_ops())
  WITH CHECK (core_auth.is_platform_ops());

CREATE OR REPLACE FUNCTION div_fleet.get_carrier_payout_eligibility(p_carrier_org_id uuid)
RETURNS TABLE (
  carrier_org_id uuid,
  has_verified_bank boolean,
  cooldown_cleared boolean,
  ops_approved boolean,
  eligible_for_payout boolean,
  reason_code text
)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, div_fleet, core_exec, core_auth AS $$
DECLARE
  v_caller uuid := core_auth.require_tenant_id();
  v_bank div_fleet.payee_bank_accounts%ROWTYPE;
BEGIN
  IF v_caller <> p_carrier_org_id AND NOT core_auth.is_platform_ops() AND NOT EXISTS (
    SELECT 1 FROM core_exec.trips t WHERE t.carrier_org_id = p_carrier_org_id AND t.shipper_org_id = v_caller
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN_ELIGIBILITY_CHECK';
  END IF;
  SELECT * INTO v_bank
  FROM div_fleet.payee_bank_accounts b
  WHERE b.tenant_id = p_carrier_org_id AND b.carrier_org_id = p_carrier_org_id AND b.is_primary = true
  ORDER BY b.created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN QUERY SELECT p_carrier_org_id, false, false, false, false, 'NO_PRIMARY_BANK_ACCOUNT'::text;
    RETURN;
  END IF;

  RETURN QUERY SELECT
    p_carrier_org_id,
    v_bank.penny_drop_verified,
    (v_bank.cooldown_until_utc <= now()),
    (v_bank.ops_approved_at IS NOT NULL),
    (v_bank.penny_drop_verified AND v_bank.cooldown_until_utc <= now() AND v_bank.ops_approved_at IS NOT NULL),
    CASE
      WHEN NOT v_bank.penny_drop_verified THEN 'PENNY_DROP_PENDING'
      WHEN v_bank.cooldown_until_utc > now() THEN 'COOLDOWN_48H_ACTIVE'
      WHEN v_bank.ops_approved_at IS NULL THEN 'OPS_APPROVAL_PENDING'
      ELSE 'ELIGIBLE'
    END;
END;
$$;

-- ============================================================================
-- 4. DIV_TRUST (Level 1): Verification Credentials, DPDP Consent & E1 Quarantine
-- ============================================================================
CREATE TABLE div_trust.verification_credentials (
  credential_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  subject_pseudonym_id uuid NOT NULL,
  jurisdiction_code char(2) NOT NULL DEFAULT 'IN',
  entity_type text NOT NULL CHECK (entity_type IN ('ORG', 'VEHICLE', 'DRIVER')),
  credential_type text NOT NULL CHECK (credential_type IN (
    'VAHAN_RC', 'SARATHI_DL', 'PA_SUBMERCHANT_CPV', 'PAN', 'GSTIN', 'TDS_393_4_DECL', 'INSURANCE'
  )),
  verification_tier text NOT NULL CHECK (verification_tier IN ('ULIP', 'MANUAL_E2', 'PA_API')),
  status text NOT NULL CHECK (status IN ('VERIFIED', 'EXPIRED', 'REVOKED', 'PENDING')),
  verified_at timestamptz NOT NULL,
  ttl_expires_at timestamptz NOT NULL,
  evidence_hash char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_trust_cred_subject ON div_trust.verification_credentials (subject_pseudonym_id, credential_type, ttl_expires_at);
ALTER TABLE div_trust.verification_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_trust.verification_credentials FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_trust_cred_tenant ON div_trust.verification_credentials
  USING (tenant_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

CREATE TABLE div_trust.consent_records (
  consent_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  subject_pseudonym_id uuid NOT NULL,
  purpose_code text NOT NULL CHECK (purpose_code IN ('TRIP_GPS', 'DL_VERIFICATION', 'ORDER_DOCS')),
  consent_modality text NOT NULL CHECK (consent_modality IN ('AUDIO_VISUAL_OTP', 'WEB_EXPLICIT')),
  granted boolean NOT NULL,
  notice_version text NOT NULL,
  recorded_utc timestamptz NOT NULL DEFAULT now(),
  withdrawn_utc timestamptz
);
ALTER TABLE div_trust.consent_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_trust.consent_records FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_consent_tenant ON div_trust.consent_records
  USING (tenant_id = core_auth.require_tenant_id());

CREATE TABLE div_trust.quarantine_queue_e1 (
  quarantine_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  trip_id uuid NOT NULL,
  evidence_id uuid NOT NULL,
  driver_pseudonym_id uuid NOT NULL,
  reason_code text NOT NULL CHECK (reason_code IN ('SIG_INVALID', 'SEQ_GAP', 'HASH_MISMATCH', 'CLOCK_SKEW', 'MEDIA_MISSING', 'BLUR_REJECTED')),
  raw_envelope jsonb NOT NULL,
  triage_status text NOT NULL DEFAULT 'OPEN' CHECK (triage_status IN ('OPEN', 'REMEDIATED', 'REJECTED')),
  resolution_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
ALTER TABLE div_trust.quarantine_queue_e1 ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_trust.quarantine_queue_e1 FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_quarantine_select ON div_trust.quarantine_queue_e1 FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_quarantine_insert ON div_trust.quarantine_queue_e1 FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_quarantine_ops_update ON div_trust.quarantine_queue_e1 FOR UPDATE
  USING (core_auth.is_platform_ops())
  WITH CHECK (core_auth.is_platform_ops());

-- ============================================================================
-- 5. DIV_COMPLIANCE (Level 2): Immutable Tax Snapshots, FY Accumulators & EWB
-- ============================================================================
CREATE TABLE div_compliance.tax_rule_snapshots (
  snapshot_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  jurisdiction_code char(2) NOT NULL DEFAULT 'IN',
  effective_from_utc timestamptz NOT NULL,
  effective_to_utc timestamptz,
  gst_mode text NOT NULL CHECK (gst_mode IN ('GTA_5_RCM', 'GTA_5_FCM_NO_ITC', 'GTA_18_FCM_ITC', 'MULTIMODAL_5', 'MULTIMODAL_18', 'PLATFORM_18')),
  gst_rate_bps integer NOT NULL CHECK (gst_rate_bps >= 0),
  irn_exempt boolean NOT NULL,
  tds_section_code text NOT NULL CHECK (tds_section_code IN ('IT2025_393_1_6I_1PCT', 'IT2025_393_1_6I_2PCT', 'IT2025_393_4_8_0PCT', 'IT2025_397_2_20PCT')),
  tds_rate_bps integer NOT NULL CHECK (tds_rate_bps >= 0),
  flag_config_hash char(64) NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE OR REPLACE FUNCTION div_compliance.prevent_snapshot_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'TAX_SNAPSHOT_IMMUTABLE: cannot mutate historical snapshot %', OLD.snapshot_id;
END;
$$;
CREATE TRIGGER trg_tax_snapshot_immutable BEFORE UPDATE OR DELETE ON div_compliance.tax_rule_snapshots
  FOR EACH ROW EXECUTE FUNCTION div_compliance.prevent_snapshot_mutation();

INSERT INTO div_compliance.tax_rule_snapshots (
  snapshot_id, effective_from_utc, gst_mode, gst_rate_bps, irn_exempt, tds_section_code, tds_rate_bps, flag_config_hash
) VALUES (
  '00000000-0000-7000-8000-000000000001', '2026-04-01T00:00:00Z', 'GTA_18_FCM_ITC', 1800, true,
  'IT2025_393_4_8_0PCT', 0, 'a89fb08cafdf6ef22a90b2a60b125f53257df69d626ef60f9a6798bcce66db49'
) ON CONFLICT (snapshot_id) DO NOTHING;

CREATE TABLE div_compliance.tds_fy_accumulators (
  tenant_id uuid NOT NULL,
  payer_org_id uuid NOT NULL,
  payee_org_id uuid NOT NULL,
  fiscal_year char(7) NOT NULL,
  cumulative_gross_minor bigint NOT NULL DEFAULT 0 CHECK (cumulative_gross_minor >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (payer_org_id, payee_org_id, fiscal_year)
);
CREATE TRIGGER trg_tds_fy_touch BEFORE UPDATE ON div_compliance.tds_fy_accumulators
  FOR EACH ROW EXECUTE FUNCTION core_auth.touch_updated_at();
ALTER TABLE div_compliance.tds_fy_accumulators ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_compliance.tds_fy_accumulators FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_tds_fy_read ON div_compliance.tds_fy_accumulators FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR payee_org_id = core_auth.require_tenant_id());
CREATE POLICY rls_tds_fy_write ON div_compliance.tds_fy_accumulators FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id());
CREATE POLICY rls_tds_fy_update ON div_compliance.tds_fy_accumulators FOR UPDATE
  USING (tenant_id = core_auth.require_tenant_id())
  WITH CHECK (tenant_id = core_auth.require_tenant_id());

CREATE TABLE div_compliance.compliance_clearances (
  clearance_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  counterparty_org_id uuid,
  trip_id uuid NOT NULL UNIQUE,
  status text NOT NULL CHECK (status IN ('PENDING', 'CLEARED_E3', 'PROVISIONAL_E2', 'E2_OVERDUE_HOLD', 'BLOCKED')),
  e2_sla_deadline_utc timestamptz,
  approved_by_actor uuid,
  reason_code text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER trg_clearances_touch BEFORE UPDATE ON div_compliance.compliance_clearances
  FOR EACH ROW EXECUTE FUNCTION core_auth.touch_updated_at();
ALTER TABLE div_compliance.compliance_clearances ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_compliance.compliance_clearances FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_clearance_read ON div_compliance.compliance_clearances FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR counterparty_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_clearance_ops_write ON div_compliance.compliance_clearances FOR INSERT
  WITH CHECK (core_auth.is_platform_ops() OR tenant_id = core_auth.require_tenant_id());
CREATE POLICY rls_clearance_ops_update ON div_compliance.compliance_clearances FOR UPDATE
  USING (core_auth.is_platform_ops())
  WITH CHECK (core_auth.is_platform_ops());

CREATE OR REPLACE FUNCTION div_compliance.update_clearance_status(
  p_trip_id uuid,
  p_status text,
  p_reason_code text,
  p_approved_by_actor uuid,
  p_e2_sla_deadline_utc timestamptz DEFAULT NULL
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, div_compliance, core_auth AS $$
DECLARE
  v_caller uuid := core_auth.require_tenant_id();
  v_rec div_compliance.compliance_clearances%ROWTYPE;
BEGIN
  IF p_status NOT IN ('PENDING', 'CLEARED_E3', 'PROVISIONAL_E2', 'E2_OVERDUE_HOLD', 'BLOCKED') THEN
    RAISE EXCEPTION 'INVALID_CLEARANCE_STATUS';
  END IF;
  SELECT * INTO v_rec
  FROM div_compliance.compliance_clearances
  WHERE trip_id = p_trip_id
    AND (tenant_id = v_caller OR counterparty_org_id = v_caller OR core_auth.is_platform_ops())
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CLEARANCE_NOT_FOUND_OR_FORBIDDEN';
  END IF;
  -- Overriding an Ops/Legal BLOCKED or E2_OVERDUE_HOLD requires Platform Ops
  IF v_rec.status IN ('BLOCKED', 'E2_OVERDUE_HOLD') AND p_status IN ('PROVISIONAL_E2', 'CLEARED_E3') AND NOT core_auth.is_platform_ops() THEN
    RAISE EXCEPTION 'FORBIDDEN_BLOCKED_HOLD_OPS_ONLY';
  END IF;

  UPDATE div_compliance.compliance_clearances
  SET status = p_status,
      reason_code = p_reason_code,
      approved_by_actor = p_approved_by_actor,
      e2_sla_deadline_utc = CASE
        WHEN p_status = 'PROVISIONAL_E2' THEN COALESCE(p_e2_sla_deadline_utc, compliance_clearances.e2_sla_deadline_utc, now() + interval '24 hours')
        ELSE COALESCE(p_e2_sla_deadline_utc, compliance_clearances.e2_sla_deadline_utc)
      END
  WHERE clearance_id = v_rec.clearance_id;
  RETURN v_rec.clearance_id;
END;
$$;

CREATE TABLE div_compliance.eway_bills (
  ewb_record_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  counterparty_org_id uuid,
  trip_id uuid NOT NULL,
  ewb_number text,
  part_a_status text NOT NULL CHECK (part_a_status IN ('PENDING', 'STAGED', 'ACTIVE', 'FAILED')),
  part_b_status text NOT NULL CHECK (part_b_status IN ('NOT_REQUIRED', 'PENDING_HOLD', 'ACTIVE', 'EXPIRED')),
  gsp_provider text CHECK (gsp_provider IS NULL OR gsp_provider IN ('GSP_A', 'GSP_B')),
  flag_config_hash char(64) NOT NULL,
  valid_until_utc timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER trg_ewb_touch BEFORE UPDATE ON div_compliance.eway_bills
  FOR EACH ROW EXECUTE FUNCTION core_auth.touch_updated_at();
ALTER TABLE div_compliance.eway_bills ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_compliance.eway_bills FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_ewb_read ON div_compliance.eway_bills FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR counterparty_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_ewb_write ON div_compliance.eway_bills FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id() OR counterparty_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_ewb_update ON div_compliance.eway_bills FOR UPDATE
  USING (tenant_id = core_auth.require_tenant_id() OR counterparty_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops())
  WITH CHECK (tenant_id = core_auth.require_tenant_id() OR counterparty_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

-- ============================================================================
-- 6. DIV_FREIGHT (Level 2): Orders, Quotes, Offers, Tenders, Envelopes & Margins
-- ============================================================================
CREATE TABLE div_freight.transport_orders (
  order_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  shipper_org_id uuid NOT NULL,
  parent_order_id uuid,
  upstream_order_id uuid,
  handoff_ref uuid,
  origin_geog geography(Point, 4326) NOT NULL,
  destination_geog geography(Point, 4326) NOT NULL,
  vehicle_profile text NOT NULL,
  cargo_weight_kg integer NOT NULL CHECK (cargo_weight_kg > 0),
  cargo_flags jsonb NOT NULL DEFAULT '{}'::jsonb,
  pickup_window_start timestamptz NOT NULL,
  pickup_window_end timestamptz NOT NULL,
  estimated_transit_sec integer NOT NULL CHECK (estimated_transit_sec > 0),
  settlement_track_preference text NOT NULL DEFAULT 'PA_ESCROW' CHECK (settlement_track_preference IN ('PA_ESCROW', 'OFF_ESCROW_UTR')),
  iana_timezone text NOT NULL DEFAULT 'Asia/Kolkata',
  status text NOT NULL CHECK (status IN ('DRAFT', 'TENDERING', 'AWARDED', 'IN_EXECUTION', 'COMPLETED', 'CANCELLED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_pickup_window CHECK (pickup_window_end > pickup_window_start)
);
CREATE INDEX idx_orders_origin_gist ON div_freight.transport_orders USING gist (origin_geog);
CREATE INDEX idx_orders_dest_gist ON div_freight.transport_orders USING gist (destination_geog);
ALTER TABLE div_freight.transport_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_freight.transport_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_orders_tenant ON div_freight.transport_orders
  USING (tenant_id = core_auth.require_tenant_id() OR shipper_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

CREATE TABLE div_freight.quotes (
  quote_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  order_id uuid NOT NULL REFERENCES div_freight.transport_orders(order_id),
  settlement_track text NOT NULL CHECK (settlement_track IN ('PA_ESCROW', 'OFF_ESCROW_UTR')),
  gross_shipper_minor bigint NOT NULL CHECK (gross_shipper_minor >= 0),
  currency_code char(3) NOT NULL DEFAULT 'INR',
  minor_unit_exponent smallint NOT NULL DEFAULT 2,
  tax_rule_snapshot_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE div_freight.quotes ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_freight.quotes FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_quotes_shipper ON div_freight.quotes
  USING (tenant_id = core_auth.require_tenant_id());

CREATE TABLE div_freight.quote_carrier_offers (
  offer_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  shipper_tenant_id uuid NOT NULL,
  order_id uuid NOT NULL REFERENCES div_freight.transport_orders(order_id),
  quote_id uuid NOT NULL UNIQUE REFERENCES div_freight.quotes(quote_id),
  quote_lock_id uuid UNIQUE,
  quote_lock_carrier_org_id uuid,
  quote_lock_expires_at timestamptz,
  settlement_track text NOT NULL CHECK (settlement_track IN ('PA_ESCROW', 'OFF_ESCROW_UTR')),
  carrier_payable_minor bigint NOT NULL CHECK (carrier_payable_minor >= 0),
  currency_code char(3) NOT NULL DEFAULT 'INR',
  minor_unit_exponent smallint NOT NULL DEFAULT 2,
  tax_rule_snapshot_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE div_freight.tenders (
  tender_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  order_id uuid NOT NULL REFERENCES div_freight.transport_orders(order_id),
  quote_id uuid NOT NULL REFERENCES div_freight.quotes(quote_id),
  offer_id uuid NOT NULL REFERENCES div_freight.quote_carrier_offers(offer_id),
  cascade_rank text NOT NULL DEFAULT 'SPOT' CHECK (cascade_rank IN ('RANK_1', 'RANK_2', 'SPOT')),
  invited_carrier_org_id uuid,
  awarded_carrier_org_id uuid,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'AWARDED', 'CANCELLED', 'EXPIRED')),
  version integer NOT NULL DEFAULT 1,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE div_freight.tenders ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_freight.tenders FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_tenders_select ON div_freight.tenders FOR SELECT
  USING (
    tenant_id = core_auth.require_tenant_id()
    OR awarded_carrier_org_id = core_auth.require_tenant_id()
    OR (status = 'OPEN' AND (invited_carrier_org_id IS NULL OR invited_carrier_org_id = core_auth.require_tenant_id()))
  );
CREATE POLICY rls_tenders_insert ON div_freight.tenders FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id());
CREATE POLICY rls_tenders_owner_update ON div_freight.tenders FOR UPDATE
  USING (tenant_id = core_auth.require_tenant_id())
  WITH CHECK (tenant_id = core_auth.require_tenant_id());

-- Strict Carrier Offer RLS: NEVER exposes carrier_payable_minor to Shippers, strictly scoped to eligible CARRIER/BROKER_3PL or Platform Ops
ALTER TABLE div_freight.quote_carrier_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_freight.quote_carrier_offers FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_offers_carrier_read ON div_freight.quote_carrier_offers FOR SELECT
  USING (
    core_auth.is_platform_ops()
    OR (
      core_auth.is_carrier_or_3pl()
      AND core_auth.require_tenant_id() <> shipper_tenant_id
      AND EXISTS (
        SELECT 1 FROM div_freight.tenders t
        WHERE t.offer_id = quote_carrier_offers.offer_id
          AND (
            t.awarded_carrier_org_id = core_auth.require_tenant_id()
            OR (t.status = 'OPEN' AND (t.invited_carrier_org_id IS NULL OR t.invited_carrier_org_id = core_auth.require_tenant_id()))
          )
      )
    )
  );
CREATE POLICY rls_offers_shipper_insert ON div_freight.quote_carrier_offers FOR INSERT
  WITH CHECK (shipper_tenant_id = core_auth.require_tenant_id());

-- Atomic quote_lock RPC (revokes direct UPDATE on quote_carrier_offers from app_runtime)
CREATE OR REPLACE FUNCTION div_freight.lock_carrier_offer(p_tender_id uuid, p_ttl_seconds integer DEFAULT 300)
RETURNS TABLE (offer_id uuid, quote_lock_id uuid, quote_lock_expires_at timestamptz, carrier_payable_minor bigint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, div_freight, core_auth AS $$
DECLARE
  v_caller uuid := core_auth.require_tenant_id();
  v_ttl integer := LEAST(GREATEST(p_ttl_seconds, 60), 600);
  v_tender div_freight.tenders%ROWTYPE;
BEGIN
  IF NOT core_auth.is_carrier_or_3pl() THEN
    RAISE EXCEPTION 'FORBIDDEN_TENDER_LOCK';
  END IF;
  SELECT * INTO v_tender FROM div_freight.tenders WHERE tender_id = p_tender_id FOR UPDATE;
  IF NOT FOUND OR v_tender.status <> 'OPEN' OR v_tender.expires_at <= now() THEN
    RAISE EXCEPTION 'TENDER_NOT_OPEN_FOR_LOCK';
  END IF;
  IF v_caller = v_tender.tenant_id OR (v_tender.invited_carrier_org_id IS NOT NULL AND v_tender.invited_carrier_org_id <> v_caller) THEN
    RAISE EXCEPTION 'FORBIDDEN_TENDER_LOCK';
  END IF;

  RETURN QUERY
  UPDATE div_freight.quote_carrier_offers o
  SET quote_lock_id = gen_random_uuid(),
      quote_lock_carrier_org_id = v_caller,
      quote_lock_expires_at = now() + make_interval(secs => v_ttl)
  WHERE o.offer_id = v_tender.offer_id
    AND (o.quote_lock_id IS NULL OR o.quote_lock_expires_at < now() OR o.quote_lock_carrier_org_id = v_caller)
  RETURNING o.offer_id, o.quote_lock_id, o.quote_lock_expires_at, o.carrier_payable_minor;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'QUOTE_LOCK_HELD_BY_ANOTHER_CARRIER';
  END IF;
END;
$$;

CREATE TABLE div_freight.commercial_envelopes (
  envelope_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  counterparty_org_id uuid NOT NULL,
  order_id uuid NOT NULL,
  trip_id uuid,
  settlement_track text NOT NULL CHECK (settlement_track IN ('PA_ESCROW', 'OFF_ESCROW_UTR')),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  currency_code char(3) NOT NULL DEFAULT 'INR',
  minor_unit_exponent smallint NOT NULL DEFAULT 2,
  tax_rule_snapshot_id uuid NOT NULL,
  version integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE div_freight.commercial_envelopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_freight.commercial_envelopes FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_comm_env_read ON div_freight.commercial_envelopes FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR counterparty_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_comm_env_insert ON div_freight.commercial_envelopes FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id());
CREATE POLICY rls_comm_env_update ON div_freight.commercial_envelopes FOR UPDATE
  USING (tenant_id = core_auth.require_tenant_id())
  WITH CHECK (tenant_id = core_auth.require_tenant_id());

CREATE TABLE div_freight.envelope_internal_margins (
  envelope_id uuid PRIMARY KEY REFERENCES div_freight.commercial_envelopes(envelope_id),
  platform_fee_minor bigint NOT NULL CHECK (platform_fee_minor > 0),
  estimated_cogs_minor bigint NOT NULL CHECK (estimated_cogs_minor >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_p12_margin_floor CHECK (
    platform_fee_minor > estimated_cogs_minor
    AND estimated_cogs_minor * 100 <= (platform_fee_minor - estimated_cogs_minor) * 15
  )
);

CREATE OR REPLACE FUNCTION div_freight.record_internal_margin(p_envelope_id uuid, p_fee_minor bigint, p_cogs_minor bigint)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, div_freight, core_auth AS $$
DECLARE
  v_caller uuid := core_auth.require_tenant_id();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM div_freight.commercial_envelopes e WHERE e.envelope_id = p_envelope_id AND e.tenant_id = v_caller) THEN
    RAISE EXCEPTION 'FORBIDDEN_INTERNAL_MARGIN_WRITE';
  END IF;
  INSERT INTO div_freight.envelope_internal_margins (envelope_id, platform_fee_minor, estimated_cogs_minor)
  VALUES (p_envelope_id, p_fee_minor, p_cogs_minor);
END;
$$;

CREATE TABLE div_freight.credit_debit_memos (
  memo_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  counterparty_org_id uuid NOT NULL,
  trip_id uuid NOT NULL,
  envelope_id uuid NOT NULL REFERENCES div_freight.commercial_envelopes(envelope_id),
  parent_entry_id uuid NOT NULL,
  memo_type text NOT NULL CHECK (memo_type IN ('CREDIT_MEMO', 'DEBIT_MEMO')),
  delta_minor bigint NOT NULL CHECK (delta_minor > 0),
  currency_code char(3) NOT NULL DEFAULT 'INR',
  minor_unit_exponent smallint NOT NULL DEFAULT 2,
  tax_rule_snapshot_id uuid NOT NULL,
  reason_code text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE div_freight.credit_debit_memos ENABLE ROW LEVEL SECURITY;
ALTER TABLE div_freight.credit_debit_memos FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_memos_party ON div_freight.credit_debit_memos FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR counterparty_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_memos_insert ON div_freight.credit_debit_memos FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

-- Atomic Abort & Rescue Order Creation (releases capacity lease + spawns shipper-owned rescue order linked via parent_order_id)
CREATE OR REPLACE FUNCTION div_freight.create_rescue_order(
  p_aborted_trip_id uuid,
  p_rescue_lat double precision,
  p_rescue_lon double precision,
  p_new_pickup_start timestamptz,
  p_new_pickup_end timestamptz,
  p_traceparent text
)
RETURNS TABLE (rescue_order_id uuid, aborted_trip_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, div_freight, core_exec, core_auth AS $$
DECLARE
  v_caller uuid := core_auth.require_tenant_id();
  v_trip core_exec.trips%ROWTYPE;
  v_orig div_freight.transport_orders%ROWTYPE;
  v_rescue_id uuid := gen_random_uuid();
BEGIN
  IF p_new_pickup_end <= p_new_pickup_start THEN
    RAISE EXCEPTION 'INVALID_PICKUP_WINDOW';
  END IF;
  IF p_rescue_lat IS NULL OR p_rescue_lon IS NULL OR p_rescue_lat < -90 OR p_rescue_lat > 90 OR p_rescue_lon < -180 OR p_rescue_lon > 180 THEN
    RAISE EXCEPTION 'INVALID_RESCUE_COORDINATES';
  END IF;

  SELECT * INTO v_trip FROM core_exec.trips WHERE trip_id = p_aborted_trip_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TRIP_NOT_FOUND';
  END IF;
  IF v_caller <> v_trip.shipper_org_id AND v_caller <> v_trip.carrier_org_id AND NOT core_auth.is_platform_ops() THEN
    RAISE EXCEPTION 'FORBIDDEN_ABORT_RESCUE';
  END IF;
  IF v_trip.state IN ('DELIVERED_CLEAN', 'DELIVERED_EXCEPTION', 'AUDITED_3WAY', 'SETTLED', 'CANCELLED_ABORTED', 'CANCELLED') THEN
    RAISE EXCEPTION 'TRIP_ALREADY_TERMINAL_FOR_ABORT';
  END IF;

  SELECT * INTO v_orig FROM div_freight.transport_orders WHERE order_id = v_trip.order_id;

  UPDATE core_exec.trips
  SET state = 'CANCELLED_ABORTED', version = trips.version + 1
  WHERE trips.trip_id = v_trip.trip_id;

  UPDATE core_exec.capacity_leases
  SET status = 'RELEASED'
  WHERE capacity_leases.trip_id = v_trip.trip_id AND status IN ('HOLD', 'COMMITTED');

  INSERT INTO div_freight.transport_orders (
    order_id, tenant_id, shipper_org_id, parent_order_id, upstream_order_id, handoff_ref,
    origin_geog, destination_geog, vehicle_profile, cargo_weight_kg, cargo_flags,
    pickup_window_start, pickup_window_end, estimated_transit_sec, settlement_track_preference,
    iana_timezone, status
  ) VALUES (
    v_rescue_id, v_orig.shipper_org_id, v_orig.shipper_org_id, v_orig.order_id, v_orig.order_id, v_orig.handoff_ref,
    public.ST_SetSRID(public.ST_MakePoint(p_rescue_lon, p_rescue_lat), 4326)::public.geography, v_orig.destination_geog,
    v_orig.vehicle_profile, v_orig.cargo_weight_kg, v_orig.cargo_flags,
    p_new_pickup_start, p_new_pickup_end, v_orig.estimated_transit_sec, v_orig.settlement_track_preference,
    v_orig.iana_timezone, 'DRAFT'
  );

  INSERT INTO core_auth.domain_outbox (
    tenant_id, event_id, event_type, partition_key, entity_seq, traceparent, root_trace_id, command_id, producer_module, payload
  ) VALUES (
    v_orig.shipper_org_id, gen_random_uuid(), 'trip.aborted_rescue.v1', 'trip_' || v_trip.trip_id::text, v_trip.version + 1,
    p_traceparent, COALESCE(NULLIF(split_part(p_traceparent, '-', 2), ''), repeat('0', 32)), gen_random_uuid(), 'div_freight',
    jsonb_build_object('aborted_trip_id', v_trip.trip_id, 'rescue_order_id', v_rescue_id, 'parent_order_id', v_orig.order_id)
  );

  RETURN QUERY SELECT v_rescue_id, v_trip.trip_id;
END;
$$;

-- ============================================================================
-- 7. CORE_EXEC (Level 3): Execution Graph (ZERO Commercial Rates, ZERO Raw PII)
-- ============================================================================
CREATE TABLE core_exec.trips (
  trip_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL,
  shipper_org_id uuid NOT NULL,
  carrier_org_id uuid NOT NULL,
  vehicle_id uuid NOT NULL,
  driver_pseudonym_id uuid NOT NULL,
  current_device_session_seq integer NOT NULL DEFAULT 1,
  execution_mode char(1) NOT NULL CHECK (execution_mode IN ('A', 'B', 'C')),
  settlement_track text NOT NULL CHECK (settlement_track IN ('PA_ESCROW', 'OFF_ESCROW_UTR')),
  state text NOT NULL CHECK (state IN (
    'AWARDED_PENDING_COMPLIANCE', 'COMPLIANCE_HOLD', 'DISPATCH_CLEARED',
    'IN_YMS_STAGING', 'AT_PICKUP_LOADING', 'IN_TRANSIT', 'CANCELLED_ABORTED', 'CANCELLED',
    'SPLIT_RECOVERY', 'AT_CONSIGNEE_STAGING', 'UNLOADING_DOCK', 'DELIVERED_CLEAN',
    'DELIVERED_EXCEPTION', 'AUDITED_3WAY', 'DISPUTED_HOLD', 'SETTLED'
  )),
  version integer NOT NULL DEFAULT 1,
  ro_tracking_token_hash char(64) NOT NULL UNIQUE,
  pod_action_token_hash char(64) NOT NULL UNIQUE,
  ro_token_enc text,
  pod_token_enc text,
  dock_pin_hmac_hash char(64) NOT NULL,
  pod_session_secret char(64) NOT NULL,
  pin_failed_attempts smallint NOT NULL DEFAULT 0 CHECK (pin_failed_attempts >= 0),
  action_token_expires_at timestamptz NOT NULL,
  pod_consumed_at timestamptz,
  cargo_carton_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER trg_trips_touch BEFORE UPDATE ON core_exec.trips
  FOR EACH ROW EXECUTE FUNCTION core_auth.touch_updated_at();
CREATE INDEX idx_trips_carrier_state ON core_exec.trips (carrier_org_id, state);
CREATE INDEX idx_trips_shipper_state ON core_exec.trips (shipper_org_id, state);

CREATE TABLE core_exec.trip_participants (
  trip_id uuid NOT NULL REFERENCES core_exec.trips(trip_id),
  participant_org_id uuid NOT NULL,
  participant_role text NOT NULL CHECK (participant_role IN ('SHIPPER', 'BROKER_3PL', 'CARRIER')),
  PRIMARY KEY (trip_id, participant_org_id)
);

CREATE OR REPLACE FUNCTION core_exec.is_trip_participant(p_trip_id uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core_exec AS $$
  SELECT EXISTS (
    SELECT 1 FROM core_exec.trip_participants tp
    WHERE tp.trip_id = p_trip_id AND tp.participant_org_id = core_auth.require_tenant_id()
  ) OR EXISTS (
    SELECT 1 FROM core_exec.trips t
    WHERE t.trip_id = p_trip_id AND (t.shipper_org_id = core_auth.require_tenant_id() OR t.carrier_org_id = core_auth.require_tenant_id())
  );
$$;

ALTER TABLE core_exec.trips ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_exec.trips FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_trips_select ON core_exec.trips FOR SELECT
  USING (core_exec.is_trip_participant(trip_id) OR core_auth.is_platform_ops());
CREATE POLICY rls_trips_write ON core_exec.trips FOR UPDATE
  USING (core_exec.is_platform_ops())
  WITH CHECK (core_exec.is_platform_ops());

ALTER TABLE core_exec.trip_participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_exec.trip_participants FORCE ROW LEVEL SECURITY;
-- STRICT: no self-join escalation! Only existing trip parties or Platform Ops can insert/select.
CREATE POLICY rls_trip_part_select ON core_exec.trip_participants FOR SELECT
  USING (core_exec.is_trip_participant(trip_id) OR core_auth.is_platform_ops());
CREATE POLICY rls_trip_part_insert ON core_exec.trip_participants FOR INSERT
  WITH CHECK (core_exec.is_trip_participant(trip_id) OR core_auth.is_platform_ops());

CREATE SEQUENCE core_exec.fencing_token_seq START WITH 1000 INCREMENT BY 1;

CREATE TABLE core_exec.capacity_leases (
  lease_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  vehicle_id uuid NOT NULL,
  driver_pseudonym_id uuid NOT NULL,
  trip_id uuid NOT NULL REFERENCES core_exec.trips(trip_id),
  fencing_token bigint NOT NULL DEFAULT nextval('core_exec.fencing_token_seq'),
  active_window tstzrange NOT NULL,
  status text NOT NULL DEFAULT 'COMMITTED' CHECK (status IN ('HOLD', 'COMMITTED', 'RELEASED', 'EXPIRED')),
  lease_expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_valid_lease_range CHECK (
    NOT isempty(active_window) AND NOT lower_inf(active_window) AND NOT upper_inf(active_window)
  ),
  CONSTRAINT excl_no_double_vehicle_booking EXCLUDE USING gist (
    vehicle_id WITH =,
    active_window WITH &&
  ) WHERE (status IN ('HOLD', 'COMMITTED')),
  CONSTRAINT excl_no_double_driver_booking EXCLUDE USING gist (
    driver_pseudonym_id WITH =,
    active_window WITH &&
  ) WHERE (status IN ('HOLD', 'COMMITTED'))
);
ALTER TABLE core_exec.capacity_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_exec.capacity_leases FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_leases_select ON core_exec.capacity_leases FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR core_exec.is_trip_participant(trip_id) OR core_auth.is_platform_ops());

CREATE TABLE core_exec.evidence_records (
  evidence_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  trip_id uuid NOT NULL REFERENCES core_exec.trips(trip_id),
  device_session_seq integer NOT NULL DEFAULT 1,
  seq bigint NOT NULL,
  payload_schema_version integer NOT NULL DEFAULT 1,
  canonical_payload_blob text NOT NULL CHECK (canonical_payload_blob::jsonb IS NOT NULL),
  event_type text NOT NULL,
  assurance_level char(2) NOT NULL CHECK (assurance_level IN ('E0', 'E1', 'E2', 'E3', 'E4', 'E5')),
  ack_state text NOT NULL DEFAULT 'ACCEPTED' CHECK (ack_state IN ('ACCEPTED', 'QUARANTINED_E1', 'REJECTED_SUPERSEDED')),
  server_receipt_id uuid NOT NULL DEFAULT gen_random_uuid(),
  actor_pseudonym_id uuid NOT NULL,
  fencing_token bigint NOT NULL,
  device_signature text NOT NULL,
  prev_chain_hash char(64) NOT NULL,
  entry_hash char(64) NOT NULL,
  media_object_keys jsonb NOT NULL DEFAULT '[]'::jsonb,
  dek_id uuid,
  recorded_utc timestamptz NOT NULL,
  ingest_utc timestamptz NOT NULL DEFAULT now(),
  UNIQUE (trip_id, entry_hash),
  UNIQUE (trip_id, device_session_seq, seq)
);

-- P5 strict append-only trigger protecting evidence_records from mutation or deletion
CREATE OR REPLACE FUNCTION core_exec.forbid_evidence_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'EVIDENCE_IMMUTABLE: cannot delete evidence record %', OLD.evidence_id;
  END IF;
  IF NEW.trip_id <> OLD.trip_id OR NEW.seq <> OLD.seq OR NEW.canonical_payload_blob <> OLD.canonical_payload_blob
     OR NEW.device_signature <> OLD.device_signature OR NEW.prev_chain_hash <> OLD.prev_chain_hash
     OR NEW.entry_hash <> OLD.entry_hash OR NEW.recorded_utc <> OLD.recorded_utc THEN
    RAISE EXCEPTION 'EVIDENCE_IMMUTABLE: cryptographic evidence fields cannot be modified';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_evidence_immutable BEFORE UPDATE OR DELETE ON core_exec.evidence_records
  FOR EACH ROW EXECUTE FUNCTION core_exec.forbid_evidence_mutation();

ALTER TABLE core_exec.evidence_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_exec.evidence_records FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_evidence_select ON core_exec.evidence_records FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR core_exec.is_trip_participant(trip_id) OR core_auth.is_platform_ops());
CREATE POLICY rls_evidence_insert ON core_exec.evidence_records FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id() AND core_exec.is_trip_participant(trip_id));

-- Atomic audited CAS Award & Capacity Lease RPC (resolves all cross-role RLS updates cleanly in DB tx)
CREATE OR REPLACE FUNCTION core_exec.award_tender_and_create_trip(
  p_tender_id uuid,
  p_expected_version integer,
  p_quote_lock_id uuid,
  p_vehicle_id uuid,
  p_driver_pseudonym_id uuid,
  p_execution_mode char(1),
  p_ro_hash char(64),
  p_pod_hash char(64),
  p_dock_pin_hmac char(64),
  p_pod_session_secret char(64),
  p_ro_enc text,
  p_pod_enc text,
  p_traceparent text
)
RETURNS TABLE (trip_id uuid, lease_id uuid, fencing_token bigint, lease_expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, div_freight, div_fleet, div_compliance, core_exec, core_ledger, core_auth AS $$
DECLARE
  v_carrier uuid := core_auth.require_tenant_id();
  v_tender div_freight.tenders%ROWTYPE;
  v_order div_freight.transport_orders%ROWTYPE;
  v_quote div_freight.quotes%ROWTYPE;
  v_offer div_freight.quote_carrier_offers%ROWTYPE;
  v_env_id uuid := gen_random_uuid();
  v_trip_id uuid := gen_random_uuid();
  v_lease_id uuid := gen_random_uuid();
  v_fencing bigint;
  v_lease_end timestamptz;
BEGIN
  IF NOT core_auth.is_carrier_or_3pl() THEN
    RAISE EXCEPTION 'FORBIDDEN_TENDER_ACCEPT';
  END IF;

  UPDATE div_freight.tenders
  SET status = 'AWARDED',
      awarded_carrier_org_id = v_carrier,
      version = version + 1
  WHERE tender_id = p_tender_id
    AND status = 'OPEN'
    AND version = p_expected_version
    AND expires_at > now()
    AND (invited_carrier_org_id IS NULL OR invited_carrier_org_id = v_carrier)
  RETURNING * INTO v_tender;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'CAPACITY_CONFLICT: tender unavailable, expired, or version mismatch';
  END IF;

  SELECT * INTO v_offer FROM div_freight.quote_carrier_offers WHERE offer_id = v_tender.offer_id FOR UPDATE;
  IF v_offer.quote_lock_id IS NOT NULL AND v_offer.quote_lock_expires_at >= now() AND v_offer.quote_lock_carrier_org_id IS DISTINCT FROM v_carrier THEN
    RAISE EXCEPTION 'QUOTE_LOCK_HELD_BY_ANOTHER_CARRIER';
  END IF;
  IF p_quote_lock_id IS NOT NULL AND (
    v_offer.quote_lock_id IS DISTINCT FROM p_quote_lock_id
    OR v_offer.quote_lock_expires_at < now()
    OR v_offer.quote_lock_carrier_org_id IS DISTINCT FROM v_carrier
  ) THEN
    RAISE EXCEPTION 'QUOTE_LOCK_EXPIRED';
  END IF;

  SELECT * INTO v_order FROM div_freight.transport_orders WHERE order_id = v_tender.order_id FOR UPDATE;
  SELECT * INTO v_quote FROM div_freight.quotes WHERE quote_id = v_tender.quote_id;

  IF NOT EXISTS (
    SELECT 1 FROM div_fleet.vehicles v
    WHERE v.vehicle_id = p_vehicle_id AND v.carrier_org_id = v_carrier AND v.tenant_id = v_carrier AND v.availability_status = 'AVAILABLE'
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN_OR_UNAVAILABLE_VEHICLE';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM div_fleet.drivers d
    WHERE d.driver_pseudonym_id = p_driver_pseudonym_id AND d.carrier_org_id = v_carrier AND d.tenant_id = v_carrier AND d.status = 'ACTIVE'
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN_OR_INACTIVE_DRIVER';
  END IF;

  UPDATE div_freight.transport_orders SET status = 'AWARDED' WHERE order_id = v_order.order_id;
  v_lease_end := v_order.pickup_window_end + make_interval(secs => v_order.estimated_transit_sec + 86400);

  INSERT INTO core_exec.trips (
    trip_id, order_id, shipper_org_id, carrier_org_id, vehicle_id, driver_pseudonym_id,
    execution_mode, settlement_track, state, ro_tracking_token_hash, pod_action_token_hash,
    ro_token_enc, pod_token_enc, dock_pin_hmac_hash, pod_session_secret, action_token_expires_at, cargo_carton_summary
  ) VALUES (
    v_trip_id, v_order.order_id, v_order.shipper_org_id, v_carrier, p_vehicle_id, p_driver_pseudonym_id,
    p_execution_mode, v_offer.settlement_track, 'AWARDED_PENDING_COMPLIANCE', p_ro_hash, p_pod_hash,
    p_ro_enc, p_pod_enc, lower(p_dock_pin_hmac), lower(p_pod_session_secret), v_lease_end + interval '72 hours', v_order.cargo_flags
  );

  INSERT INTO core_exec.trip_participants (trip_id, participant_org_id, participant_role) VALUES
    (v_trip_id, v_order.shipper_org_id, 'SHIPPER'),
    (v_trip_id, v_carrier, 'CARRIER');

  PERFORM core_ledger.bootstrap_trip_accounts(v_trip_id, v_order.shipper_org_id, v_carrier);

  INSERT INTO div_freight.commercial_envelopes (
    envelope_id, tenant_id, counterparty_org_id, order_id, trip_id, settlement_track,
    amount_minor, currency_code, minor_unit_exponent, tax_rule_snapshot_id
  ) VALUES (
    v_env_id, v_order.shipper_org_id, v_carrier, v_order.order_id, v_trip_id, v_offer.settlement_track,
    v_offer.carrier_payable_minor, v_offer.currency_code, v_offer.minor_unit_exponent, v_offer.tax_rule_snapshot_id
  );

  INSERT INTO div_compliance.compliance_clearances (tenant_id, counterparty_org_id, trip_id, status)
  VALUES (v_order.shipper_org_id, v_carrier, v_trip_id, 'PENDING');

  INSERT INTO core_exec.capacity_leases (
    lease_id, tenant_id, vehicle_id, driver_pseudonym_id, trip_id, active_window, status, lease_expires_at
  ) VALUES (
    v_lease_id, v_carrier, p_vehicle_id, p_driver_pseudonym_id, v_trip_id,
    tstzrange(v_order.pickup_window_start, v_lease_end, '[)'), 'COMMITTED', v_lease_end
  ) RETURNING core_exec.capacity_leases.fencing_token INTO v_fencing;

  INSERT INTO core_auth.domain_outbox (
    tenant_id, event_id, event_type, partition_key, entity_seq, traceparent, root_trace_id, command_id, producer_module, payload
  ) VALUES (
    v_order.shipper_org_id, gen_random_uuid(), 'trip.awarded.v1', 'trip_' || v_trip_id::text, 1,
    p_traceparent, COALESCE(NULLIF(split_part(p_traceparent, '-', 2), ''), repeat('0', 32)), gen_random_uuid(), 'core_exec',
    jsonb_build_object('trip_id', v_trip_id, 'order_id', v_order.order_id, 'execution_mode', p_execution_mode)
  );

  RETURN QUERY SELECT v_trip_id, v_lease_id, v_fencing, v_lease_end;
END;
$$;

-- Audited FSM Transition RPC (enforces valid state edges + extends action_token_expires_at on arrival)
CREATE OR REPLACE FUNCTION core_exec.transition_trip_state(
  p_trip_id uuid,
  p_expected_version integer,
  p_next_state text,
  p_traceparent text
)
RETURNS TABLE (trip_id uuid, state text, version integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core_exec, div_freight, core_auth AS $$
#variable_conflict use_column
DECLARE
  v_caller uuid := core_auth.require_tenant_id();
  v_trip core_exec.trips%ROWTYPE;
  v_allowed boolean := false;
BEGIN
  SELECT * INTO v_trip FROM core_exec.trips WHERE trips.trip_id = p_trip_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'TRIP_NOT_FOUND';
  END IF;
  IF NOT core_exec.is_trip_participant(p_trip_id) AND NOT core_auth.is_platform_ops() THEN
    RAISE EXCEPTION 'FORBIDDEN_TRIP_TRANSITION';
  END IF;
  IF v_trip.version <> p_expected_version THEN
    RAISE EXCEPTION 'CAPACITY_CONFLICT: stale trip version';
  END IF;

  v_allowed := CASE v_trip.state
    WHEN 'AWARDED_PENDING_COMPLIANCE' THEN p_next_state IN ('COMPLIANCE_HOLD', 'DISPATCH_CLEARED', 'CANCELLED', 'CANCELLED_ABORTED')
    WHEN 'COMPLIANCE_HOLD' THEN p_next_state IN ('DISPATCH_CLEARED', 'CANCELLED', 'CANCELLED_ABORTED')
    WHEN 'DISPATCH_CLEARED' THEN p_next_state IN ('IN_YMS_STAGING', 'AT_PICKUP_LOADING', 'IN_TRANSIT', 'CANCELLED', 'CANCELLED_ABORTED')
    WHEN 'IN_YMS_STAGING' THEN p_next_state IN ('AT_PICKUP_LOADING', 'IN_TRANSIT', 'CANCELLED_ABORTED')
    WHEN 'AT_PICKUP_LOADING' THEN p_next_state IN ('IN_TRANSIT', 'SPLIT_RECOVERY', 'CANCELLED_ABORTED')
    WHEN 'IN_TRANSIT' THEN p_next_state IN ('AT_CONSIGNEE_STAGING', 'UNLOADING_DOCK', 'SPLIT_RECOVERY', 'CANCELLED_ABORTED')
    WHEN 'SPLIT_RECOVERY' THEN p_next_state IN ('IN_TRANSIT', 'CANCELLED_ABORTED')
    WHEN 'AT_CONSIGNEE_STAGING' THEN p_next_state IN ('UNLOADING_DOCK', 'CANCELLED_ABORTED')
    WHEN 'UNLOADING_DOCK' THEN p_next_state IN ('DELIVERED_CLEAN', 'DELIVERED_EXCEPTION')
    WHEN 'DELIVERED_CLEAN' THEN p_next_state IN ('AUDITED_3WAY', 'DISPUTED_HOLD')
    WHEN 'DELIVERED_EXCEPTION' THEN p_next_state IN ('AUDITED_3WAY', 'DISPUTED_HOLD')
    WHEN 'AUDITED_3WAY' THEN p_next_state IN ('SETTLED', 'DISPUTED_HOLD')
    WHEN 'DISPUTED_HOLD' THEN p_next_state IN ('AUDITED_3WAY', 'SETTLED', 'CANCELLED_ABORTED')
    ELSE false
  END;
  IF NOT v_allowed THEN
    RAISE EXCEPTION 'INVALID_FSM_TRANSITION: % -> %', v_trip.state, p_next_state;
  END IF;

  UPDATE core_exec.trips
  SET state = p_next_state,
      version = trips.version + 1,
      action_token_expires_at = CASE
        WHEN p_next_state IN ('AT_CONSIGNEE_STAGING', 'UNLOADING_DOCK')
        THEN GREATEST(trips.action_token_expires_at, now() + interval '72 hours')
        ELSE trips.action_token_expires_at
      END
  WHERE trips.trip_id = p_trip_id
  RETURNING trips.state, trips.version INTO v_trip.state, v_trip.version;

  IF p_next_state = 'IN_TRANSIT' THEN
    UPDATE div_freight.transport_orders SET status = 'IN_EXECUTION' WHERE order_id = v_trip.order_id AND status = 'AWARDED';
  ELSIF p_next_state = 'SETTLED' THEN
    UPDATE div_freight.transport_orders SET status = 'COMPLETED' WHERE order_id = v_trip.order_id;
    UPDATE core_exec.capacity_leases SET status = 'RELEASED' WHERE capacity_leases.trip_id = p_trip_id AND status IN ('HOLD', 'COMMITTED');
  ELSIF p_next_state IN ('CANCELLED', 'CANCELLED_ABORTED') THEN
    UPDATE core_exec.capacity_leases SET status = 'RELEASED' WHERE capacity_leases.trip_id = p_trip_id AND status IN ('HOLD', 'COMMITTED');
  END IF;

  INSERT INTO core_auth.domain_outbox (
    tenant_id, event_id, event_type, partition_key, entity_seq, traceparent, root_trace_id, command_id, producer_module, payload
  ) VALUES (
    v_trip.shipper_org_id, gen_random_uuid(), 'trip.state_changed.v1', 'trip_' || v_trip.trip_id::text, v_trip.version,
    p_traceparent, COALESCE(NULLIF(split_part(p_traceparent, '-', 2), ''), repeat('0', 32)), gen_random_uuid(), 'core_exec',
    jsonb_build_object('trip_id', v_trip.trip_id, 'state', v_trip.state, 'version', v_trip.version)
  );

  RETURN QUERY SELECT v_trip.trip_id, v_trip.state, v_trip.version;
END;
$$;

-- Consignee Zero-Login SECURITY DEFINER RPCs
CREATE OR REPLACE FUNCTION core_exec.lookup_trip_by_ro_token(p_token_hash char(64))
RETURNS TABLE (trip_id uuid, order_id uuid, state text, vehicle_reg text, updated_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core_exec, div_fleet AS $$
  SELECT t.trip_id, t.order_id, t.state, v.reg_number AS vehicle_reg, t.updated_at
  FROM core_exec.trips t
  LEFT JOIN div_fleet.vehicles v ON v.vehicle_id = t.vehicle_id
  WHERE t.ro_tracking_token_hash = p_token_hash;
$$;

CREATE OR REPLACE FUNCTION core_exec.lookup_trip_by_pod_token(p_token_hash char(64))
RETURNS TABLE (
  trip_id uuid, state text, vehicle_reg text, cargo_carton_summary jsonb,
  pin_failed_attempts smallint, action_token_expires_at timestamptz, pod_consumed_at timestamptz
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, core_exec, div_fleet AS $$
  SELECT t.trip_id, t.state, v.reg_number AS vehicle_reg, t.cargo_carton_summary,
         t.pin_failed_attempts, t.action_token_expires_at, t.pod_consumed_at
  FROM core_exec.trips t
  LEFT JOIN div_fleet.vehicles v ON v.vehicle_id = t.vehicle_id
  WHERE t.pod_action_token_hash = p_token_hash;
$$;

CREATE OR REPLACE FUNCTION core_exec.unlock_pod_pin(
  p_token_hash char(64),
  p_pin_hmac char(64)
)
RETURNS TABLE (outcome text, trip_id uuid, remaining_attempts smallint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core_exec, core_auth AS $$
DECLARE
  v_trip core_exec.trips%ROWTYPE;
BEGIN
  SELECT * INTO v_trip FROM core_exec.trips WHERE pod_action_token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::uuid, 0::smallint;
    RETURN;
  END IF;
  IF v_trip.pod_consumed_at IS NOT NULL THEN
    RETURN QUERY SELECT 'ALREADY_CONSUMED'::text, v_trip.trip_id, 0::smallint;
    RETURN;
  END IF;
  IF v_trip.action_token_expires_at < now() THEN
    RETURN QUERY SELECT 'EXPIRED'::text, v_trip.trip_id, 0::smallint;
    RETURN;
  END IF;
  IF v_trip.pin_failed_attempts >= 5 THEN
    RETURN QUERY SELECT 'PIN_LOCKED'::text, v_trip.trip_id, 0::smallint;
    RETURN;
  END IF;
  IF p_pin_hmac IS NULL OR v_trip.dock_pin_hmac_hash <> lower(p_pin_hmac) THEN
    UPDATE core_exec.trips SET pin_failed_attempts = pin_failed_attempts + 1 WHERE trips.trip_id = v_trip.trip_id
    RETURNING pin_failed_attempts INTO v_trip.pin_failed_attempts;
    IF v_trip.pin_failed_attempts >= 5 THEN
      RETURN QUERY SELECT 'PIN_LOCKED'::text, v_trip.trip_id, 0::smallint;
    ELSE
      RETURN QUERY SELECT 'INVALID_PIN'::text, v_trip.trip_id, GREATEST(0, 5 - v_trip.pin_failed_attempts)::smallint;
    END IF;
    RETURN;
  END IF;

  RETURN QUERY SELECT 'UNLOCKED'::text, v_trip.trip_id, GREATEST(0, 5 - v_trip.pin_failed_attempts)::smallint;
END;
$$;

CREATE OR REPLACE FUNCTION core_exec.verify_and_consume_pod(
  p_token_hash char(64),
  p_pin_hmac char(64),
  p_qr_challenge_payload text,
  p_qr_challenge_hmac char(64),
  p_decision text,
  p_shortage_units integer,
  p_notes text,
  p_traceparent text
)
RETURNS TABLE (outcome text, trip_id uuid, new_state text, consumed_at timestamptz, remaining_attempts smallint)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core_exec, core_auth AS $$
DECLARE
  v_trip core_exec.trips%ROWTYPE;
  v_now timestamptz := now();
  v_blob text;
  v_pin_ok boolean := false;
  v_qr_ok boolean := false;
BEGIN
  IF p_decision NOT IN ('FULL_ACCEPT', 'PARTIAL_SHORTAGE', 'DAMAGED_REJECT') THEN
    RAISE EXCEPTION 'INVALID_EPOD_DECISION';
  END IF;

  SELECT * INTO v_trip FROM core_exec.trips WHERE pod_action_token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND THEN
    RETURN QUERY SELECT 'NOT_FOUND'::text, NULL::uuid, NULL::text, NULL::timestamptz, 0::smallint;
    RETURN;
  END IF;
  IF v_trip.pod_consumed_at IS NOT NULL THEN
    RETURN QUERY SELECT 'ALREADY_CONSUMED'::text, v_trip.trip_id, v_trip.state, v_trip.pod_consumed_at, 0::smallint;
    RETURN;
  END IF;
  IF v_trip.action_token_expires_at < v_now THEN
    RETURN QUERY SELECT 'EXPIRED'::text, v_trip.trip_id, v_trip.state, NULL::timestamptz, 0::smallint;
    RETURN;
  END IF;
  IF v_trip.state NOT IN ('IN_TRANSIT', 'AT_CONSIGNEE_STAGING', 'UNLOADING_DOCK') THEN
    RETURN QUERY SELECT 'INVALID_TRIP_STATE'::text, v_trip.trip_id, v_trip.state, NULL::timestamptz, 0::smallint;
    RETURN;
  END IF;
  IF v_trip.pin_failed_attempts >= 5 THEN
    RETURN QUERY SELECT 'PIN_LOCKED'::text, v_trip.trip_id, v_trip.state, NULL::timestamptz, 0::smallint;
    RETURN;
  END IF;

  v_pin_ok := (p_pin_hmac IS NOT NULL AND v_trip.dock_pin_hmac_hash = lower(p_pin_hmac));
  IF p_qr_challenge_payload IS NOT NULL AND p_qr_challenge_hmac IS NOT NULL THEN
    -- Signed payload matches 03-master-data-and-integration-spec.md Sec 4.1: "<trip_id>|<seq>|<nonce_hex>"
    v_qr_ok := (
      split_part(p_qr_challenge_payload, '|', 1) = v_trip.trip_id::text
      AND split_part(p_qr_challenge_payload, '|', 2) ~ '^[0-9]+$'
      AND split_part(p_qr_challenge_payload, '|', 3) ~ '^[0-9a-fA-F]+$'
      AND encode(
        public.hmac(convert_to(p_qr_challenge_payload, 'UTF8'), convert_to(v_trip.pod_session_secret, 'UTF8'), 'sha256'),
        'hex'
      ) = lower(p_qr_challenge_hmac)
    );
  END IF;

  -- Reject unless authenticated by EITHER verified Dock PIN OR cryptographically verified FMQR1 Challenge QR HMAC
  IF NOT v_pin_ok AND NOT v_qr_ok THEN
    UPDATE core_exec.trips SET pin_failed_attempts = pin_failed_attempts + 1 WHERE trips.trip_id = v_trip.trip_id
    RETURNING pin_failed_attempts INTO v_trip.pin_failed_attempts;
    IF v_trip.pin_failed_attempts >= 5 THEN
      RETURN QUERY SELECT 'PIN_LOCKED'::text, v_trip.trip_id, v_trip.state, NULL::timestamptz, 0::smallint;
    ELSE
      RETURN QUERY SELECT 'INVALID_PIN'::text, v_trip.trip_id, v_trip.state, NULL::timestamptz, GREATEST(0, 5 - v_trip.pin_failed_attempts)::smallint;
    END IF;
    RETURN;
  END IF;

  UPDATE core_exec.trips
  SET state = CASE WHEN p_decision = 'FULL_ACCEPT' THEN 'DELIVERED_CLEAN' ELSE 'DELIVERED_EXCEPTION' END,
      pod_consumed_at = v_now,
      version = version + 1
  WHERE trips.trip_id = v_trip.trip_id
  RETURNING trips.state INTO v_trip.state;

  v_blob := json_build_object(
    'decision', p_decision,
    'shortage_units', COALESCE(p_shortage_units, 0),
    'notes', COALESCE(p_notes, ''),
    'auth_mode', CASE WHEN v_qr_ok THEN 'QR_CHALLENGE_FMQR1' ELSE 'DOCK_PIN_HMAC' END
  )::text;
  INSERT INTO core_exec.evidence_records (
    tenant_id, trip_id, device_session_seq, seq, event_type, assurance_level,
    canonical_payload_blob, actor_pseudonym_id, fencing_token, device_signature, prev_chain_hash, entry_hash, recorded_utc
  ) VALUES (
    v_trip.shipper_org_id, v_trip.trip_id, v_trip.current_device_session_seq + 1000, 1, 'CONSIGNEE_EPOD', 'E5',
    v_blob, v_trip.trip_id, 0, COALESCE(lower(p_qr_challenge_hmac), 'PIN_VERIFIED'), repeat('0', 64),
    encode(public.digest(convert_to(v_blob, 'UTF8'), 'sha256'), 'hex'), v_now
  );

  INSERT INTO core_auth.domain_outbox (
    tenant_id, event_id, event_type, partition_key, entity_seq, traceparent, root_trace_id, command_id, producer_module, payload
  ) VALUES (
    v_trip.shipper_org_id, gen_random_uuid(), 'trip.epod.consumed.v1', 'trip_' || v_trip.trip_id::text, 99,
    COALESCE(p_traceparent, '00-00000000000000000000000000000000-0000000000000000-00'),
    COALESCE(NULLIF(split_part(p_traceparent, '-', 2), ''), repeat('0', 32)),
    gen_random_uuid(), 'core_exec',
    jsonb_build_object('trip_id', v_trip.trip_id, 'state', v_trip.state, 'consumed_at', v_now, 'shortage_units', COALESCE(p_shortage_units, 0))
  );

  RETURN QUERY SELECT 'CONSUMED'::text, v_trip.trip_id, v_trip.state, v_now, GREATEST(0, 5 - v_trip.pin_failed_attempts)::smallint;
END;
$$;

CREATE OR REPLACE FUNCTION core_exec.rotate_handoff_lease(p_trip_id uuid, p_new_driver_id uuid)
RETURNS TABLE (new_fencing_token bigint, new_device_session_seq integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core_exec, core_auth AS $$
DECLARE
  v_caller uuid := core_auth.require_tenant_id();
  v_tok bigint;
  v_seq integer;
BEGIN
  UPDATE core_exec.trips
  SET driver_pseudonym_id = p_new_driver_id,
      current_device_session_seq = current_device_session_seq + 1
  WHERE trip_id = p_trip_id AND (carrier_org_id = v_caller OR core_auth.is_platform_ops())
  RETURNING current_device_session_seq INTO v_seq;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'HANDOFF_FORBIDDEN_OR_NOT_FOUND';
  END IF;

  UPDATE core_exec.capacity_leases
  SET driver_pseudonym_id = p_new_driver_id,
      fencing_token = nextval('core_exec.fencing_token_seq')
  WHERE trip_id = p_trip_id AND status = 'COMMITTED'
  RETURNING fencing_token INTO v_tok;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'HANDOFF_LEASE_MISSING';
  END IF;

  RETURN QUERY SELECT v_tok, v_seq;
END;
$$;

-- ============================================================================
-- 8. CORE_LEDGER (Level 3): ACID Double-Entry Sub-Ledger, Audit, Disputes & Recon
-- ============================================================================
CREATE TABLE core_ledger.accounts (
  account_id text PRIMARY KEY,
  tenant_id uuid NOT NULL,
  owner_org_id uuid,
  settlement_track text NOT NULL CHECK (settlement_track IN ('PA_ESCROW', 'OFF_ESCROW_UTR', 'WORKING_CAPITAL_ADVANCE')),
  currency_code char(3) NOT NULL DEFAULT 'INR',
  minor_unit_exponent smallint NOT NULL DEFAULT 2,
  posted_balance_minor bigint NOT NULL DEFAULT 0,
  pending_debit_minor bigint NOT NULL DEFAULT 0 CHECK (pending_debit_minor >= 0),
  pending_credit_minor bigint NOT NULL DEFAULT 0 CHECK (pending_credit_minor >= 0),
  allow_negative boolean NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_posted_non_negative CHECK (allow_negative OR (posted_balance_minor - pending_debit_minor) >= 0)
);
CREATE TRIGGER trg_accounts_touch BEFORE UPDATE ON core_ledger.accounts
  FOR EACH ROW EXECUTE FUNCTION core_auth.touch_updated_at();
ALTER TABLE core_ledger.accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_ledger.accounts FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_accounts_select ON core_ledger.accounts FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR owner_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

CREATE TABLE core_ledger.journal_entries (
  entry_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  counterparty_org_id uuid,
  idempotency_key text NOT NULL UNIQUE,
  pa_order_id text UNIQUE,
  trip_id uuid,
  settlement_track text NOT NULL CHECK (settlement_track IN ('PA_ESCROW', 'OFF_ESCROW_UTR', 'WORKING_CAPITAL_ADVANCE')),
  currency_code char(3) NOT NULL DEFAULT 'INR',
  minor_unit_exponent smallint NOT NULL DEFAULT 2,
  entry_state text NOT NULL CHECK (entry_state IN ('INFLIGHT', 'COMMITTED', 'REVERSED')),
  parent_entry_id uuid REFERENCES core_ledger.journal_entries(entry_id),
  reverses_entry_id uuid REFERENCES core_ledger.journal_entries(entry_id),
  tax_rule_snapshot_id uuid,
  traceparent text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX uniq_single_reversal ON core_ledger.journal_entries (reverses_entry_id) WHERE reverses_entry_id IS NOT NULL;
ALTER TABLE core_ledger.journal_entries ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_ledger.journal_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_entries_select ON core_ledger.journal_entries FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR counterparty_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

CREATE TABLE core_ledger.postings (
  posting_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  counterparty_org_id uuid,
  entry_id uuid NOT NULL REFERENCES core_ledger.journal_entries(entry_id),
  account_id text NOT NULL REFERENCES core_ledger.accounts(account_id),
  direction smallint NOT NULL CHECK (direction IN (1, -1)),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  currency_code char(3) NOT NULL DEFAULT 'INR',
  minor_unit_exponent smallint NOT NULL DEFAULT 2,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_postings_entry ON core_ledger.postings (entry_id);
CREATE INDEX idx_postings_account ON core_ledger.postings (account_id, created_at);
ALTER TABLE core_ledger.postings ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_ledger.postings FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_postings_select ON core_ledger.postings FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR counterparty_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

CREATE OR REPLACE FUNCTION core_ledger.forbid_posting_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'LEDGER_IMMUTABLE: postings rows cannot be updated or deleted (%).', OLD.posting_id;
END;
$$;
CREATE TRIGGER trg_postings_immutable BEFORE UPDATE OR DELETE ON core_ledger.postings
  FOR EACH ROW EXECUTE FUNCTION core_ledger.forbid_posting_mutation();

CREATE OR REPLACE FUNCTION core_ledger.forbid_entry_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'LEDGER_ENTRY_IMMUTABLE: cannot delete journal_entry %', OLD.entry_id;
  END IF;
  IF OLD.entry_state IN ('COMMITTED', 'REVERSED') THEN
    RAISE EXCEPTION 'LEDGER_ENTRY_IMMUTABLE: finalized entry % cannot mutate', OLD.entry_id;
  END IF;
  IF NEW.tenant_id <> OLD.tenant_id OR NEW.counterparty_org_id IS DISTINCT FROM OLD.counterparty_org_id
     OR NEW.idempotency_key <> OLD.idempotency_key OR NEW.settlement_track <> OLD.settlement_track
     OR NEW.currency_code <> OLD.currency_code OR NEW.minor_unit_exponent <> OLD.minor_unit_exponent
     OR NEW.trip_id IS DISTINCT FROM OLD.trip_id OR NEW.parent_entry_id IS DISTINCT FROM OLD.parent_entry_id
     OR NEW.reverses_entry_id IS DISTINCT FROM OLD.reverses_entry_id THEN
    RAISE EXCEPTION 'LEDGER_HEADER_IMMUTABLE: cannot alter header metadata during INFLIGHT transition %', OLD.entry_id;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER trg_entries_immutable BEFORE UPDATE OR DELETE ON core_ledger.journal_entries
  FOR EACH ROW EXECUTE FUNCTION core_ledger.forbid_entry_mutation();

CREATE OR REPLACE FUNCTION core_ledger.verify_entry_on_commit() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core_ledger AS $$
DECLARE
  target_entry_id uuid := NEW.entry_id;
  leg_count integer;
  matched_accounts integer;
  net_sum bigint;
  e_track text;
  e_curr char(3);
  e_exp smallint;
  mismatch_count integer;
BEGIN
  SELECT settlement_track, currency_code, minor_unit_exponent
  INTO e_track, e_curr, e_exp
  FROM core_ledger.journal_entries WHERE entry_id = target_entry_id;

  SELECT COUNT(*), COALESCE(SUM(direction * amount_minor), 0)
  INTO leg_count, net_sum
  FROM core_ledger.postings WHERE entry_id = target_entry_id;

  IF leg_count < 2 THEN
    RAISE EXCEPTION 'LEDGER_MIN_LEGS: entry_id % has % legs (min 2)', target_entry_id, leg_count;
  END IF;
  IF net_sum <> 0 THEN
    RAISE EXCEPTION 'LEDGER_UNBALANCED: entry_id % net_sum=%', target_entry_id, net_sum;
  END IF;

  SELECT COUNT(*),
         COUNT(*) FILTER (WHERE a.settlement_track <> e_track OR p.currency_code <> e_curr OR p.minor_unit_exponent <> e_exp OR a.currency_code <> e_curr OR a.minor_unit_exponent <> e_exp)
  INTO matched_accounts, mismatch_count
  FROM core_ledger.postings p
  JOIN core_ledger.accounts a ON a.account_id = p.account_id
  WHERE p.entry_id = target_entry_id;

  IF matched_accounts <> leg_count OR mismatch_count > 0 THEN
    RAISE EXCEPTION 'TRACK_COMMINGLING_VIOLATION: entry_id % violated track (%) / currency (%)', target_entry_id, e_track, e_curr;
  END IF;
  RETURN NEW;
END;
$$;

CREATE CONSTRAINT TRIGGER trg_verify_entry_postings
  AFTER INSERT ON core_ledger.postings
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION core_ledger.verify_entry_on_commit();

CREATE CONSTRAINT TRIGGER trg_verify_entry_header
  AFTER INSERT OR UPDATE ON core_ledger.journal_entries
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION core_ledger.verify_entry_on_commit();

-- Seed canonical @-prefixed Platform singleton INR ledger accounts + Org/Trip CoA bootstrappers
INSERT INTO core_ledger.accounts (account_id, tenant_id, owner_org_id, settlement_track, allow_negative) VALUES
  ('@escrow:pa_omnibus', '00000000-0000-7000-8000-000000000000', NULL, 'PA_ESCROW', true),
  ('@platform:pa_commission_unswept', '00000000-0000-7000-8000-000000000000', NULL, 'PA_ESCROW', false),
  ('@clearing:pa_escrow:tds', '00000000-0000-7000-8000-000000000000', NULL, 'PA_ESCROW', false),
  ('@clearing:pa_escrow:gst', '00000000-0000-7000-8000-000000000000', NULL, 'PA_ESCROW', false),
  ('@off_escrow:advance_recovery_memo', '00000000-0000-7000-8000-000000000000', NULL, 'OFF_ESCROW_UTR', false),
  ('@clearing:off_escrow:tds', '00000000-0000-7000-8000-000000000000', NULL, 'OFF_ESCROW_UTR', false),
  ('@clearing:off_escrow:gst', '00000000-0000-7000-8000-000000000000', NULL, 'OFF_ESCROW_UTR', false),
  ('@advance:platform_funding_pool', '00000000-0000-7000-8000-000000000000', NULL, 'WORKING_CAPITAL_ADVANCE', true),
  ('@advance:offset_cleared', '00000000-0000-7000-8000-000000000000', NULL, 'WORKING_CAPITAL_ADVANCE', true)
ON CONFLICT (account_id) DO NOTHING;

CREATE OR REPLACE FUNCTION core_ledger.bootstrap_org_accounts(p_org_id uuid, p_org_type text)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core_ledger, core_auth AS $$
DECLARE
  v_caller_txt text := current_setting('app.tenant_id', true);
BEGIN
  IF v_caller_txt IS NOT NULL AND btrim(v_caller_txt) <> '' THEN
    IF v_caller_txt::uuid <> p_org_id AND NOT core_auth.is_platform_ops() THEN
      RAISE EXCEPTION 'FORBIDDEN_ORG_COA_BOOTSTRAP';
    END IF;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM core_auth.organizations o WHERE o.org_id = p_org_id AND o.org_type = p_org_type) THEN
    RAISE EXCEPTION 'INVALID_ORG_FOR_COA_BOOTSTRAP';
  END IF;
  IF p_org_type IN ('SHIPPER', 'BROKER_3PL') THEN
    INSERT INTO core_ledger.accounts (account_id, tenant_id, owner_org_id, settlement_track, allow_negative) VALUES
      ('@shipper:' || p_org_id::text || ':pa_receivable', p_org_id, p_org_id, 'PA_ESCROW', true),
      ('@shipper:' || p_org_id::text || ':off_receivable', p_org_id, p_org_id, 'OFF_ESCROW_UTR', true)
    ON CONFLICT (account_id) DO NOTHING;
  END IF;
  IF p_org_type IN ('CARRIER', 'BROKER_3PL') THEN
    INSERT INTO core_ledger.accounts (account_id, tenant_id, owner_org_id, settlement_track, allow_negative) VALUES
      ('@carrier:' || p_org_id::text || ':pa_payable', p_org_id, p_org_id, 'PA_ESCROW', false),
      ('@carrier:' || p_org_id::text || ':pa_payout_pending', p_org_id, p_org_id, 'PA_ESCROW', false),
      ('@off_escrow:carrier:' || p_org_id::text || ':payable', p_org_id, p_org_id, 'OFF_ESCROW_UTR', false)
    ON CONFLICT (account_id) DO NOTHING;
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION core_ledger.bootstrap_trip_accounts(p_trip_id uuid, p_shipper_org_id uuid, p_carrier_org_id uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core_ledger, core_exec, core_auth AS $$
DECLARE
  v_caller uuid := core_auth.require_tenant_id();
BEGIN
  IF v_caller <> p_shipper_org_id AND v_caller <> p_carrier_org_id AND NOT core_auth.is_platform_ops() THEN
    RAISE EXCEPTION 'FORBIDDEN_TRIP_COA_BOOTSTRAP';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM core_exec.trips t
    WHERE t.trip_id = p_trip_id AND t.shipper_org_id = p_shipper_org_id AND t.carrier_org_id = p_carrier_org_id
  ) THEN
    RAISE EXCEPTION 'INVALID_TRIP_FOR_COA_BOOTSTRAP';
  END IF;

  INSERT INTO core_ledger.accounts (account_id, tenant_id, owner_org_id, settlement_track, allow_negative) VALUES
    ('@shipper:' || p_shipper_org_id::text || ':pa_receivable', p_shipper_org_id, p_shipper_org_id, 'PA_ESCROW', true),
    ('@shipper:' || p_shipper_org_id::text || ':off_receivable', p_shipper_org_id, p_shipper_org_id, 'OFF_ESCROW_UTR', true),
    ('@carrier:' || p_carrier_org_id::text || ':pa_payable', p_carrier_org_id, p_carrier_org_id, 'PA_ESCROW', false),
    ('@carrier:' || p_carrier_org_id::text || ':pa_payout_pending', p_carrier_org_id, p_carrier_org_id, 'PA_ESCROW', false),
    ('@off_escrow:carrier:' || p_carrier_org_id::text || ':payable', p_carrier_org_id, p_carrier_org_id, 'OFF_ESCROW_UTR', false),
    ('@escrow:trips:' || p_trip_id::text || ':held', p_shipper_org_id, p_carrier_org_id, 'PA_ESCROW', false),
    ('@off_escrow:trips:' || p_trip_id::text, p_shipper_org_id, p_shipper_org_id, 'OFF_ESCROW_UTR', true),
    ('@advance:trips:' || p_trip_id::text, p_carrier_org_id, p_carrier_org_id, 'WORKING_CAPITAL_ADVANCE', false)
  ON CONFLICT (account_id) DO NOTHING;
END;
$$;

CREATE OR REPLACE FUNCTION core_ledger.post_balanced_entry(
  p_tenant_id uuid,
  p_counterparty_org_id uuid,
  p_idempotency_key text,
  p_trip_id uuid,
  p_settlement_track text,
  p_currency_code char(3),
  p_minor_unit_exponent smallint,
  p_entry_state text,
  p_parent_entry_id uuid,
  p_reverses_entry_id uuid,
  p_tax_rule_snapshot_id uuid,
  p_pa_order_id text,
  p_traceparent text,
  p_legs jsonb
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core_ledger, core_exec, core_auth AS $$
DECLARE
  v_caller uuid := core_auth.require_tenant_id();
  v_ops boolean := core_auth.is_platform_ops();
  v_entry_id uuid;
  v_leg RECORD;
  v_acct core_ledger.accounts%ROWTYPE;
BEGIN
  IF v_caller <> p_tenant_id AND (p_counterparty_org_id IS NULL OR v_caller <> p_counterparty_org_id) AND NOT v_ops THEN
    RAISE EXCEPTION 'FORBIDDEN_LEDGER_POST';
  END IF;
  IF p_entry_state NOT IN ('INFLIGHT', 'COMMITTED') THEN
    RAISE EXCEPTION 'INVALID_INITIAL_ENTRY_STATE';
  END IF;
  IF NOT v_ops THEN
    IF p_trip_id IS NULL OR NOT EXISTS (
      SELECT 1 FROM core_exec.trips t
      WHERE t.trip_id = p_trip_id
        AND (
          (t.shipper_org_id = p_tenant_id AND (p_counterparty_org_id IS NULL OR t.carrier_org_id = p_counterparty_org_id))
          OR (t.carrier_org_id = p_tenant_id AND (p_counterparty_org_id IS NULL OR t.shipper_org_id = p_counterparty_org_id))
        )
        AND (t.shipper_org_id = v_caller OR t.carrier_org_id = v_caller)
    ) THEN
      RAISE EXCEPTION 'FORBIDDEN_LEDGER_TRIP_SCOPE';
    END IF;
  END IF;

  SELECT entry_id INTO v_entry_id FROM core_ledger.journal_entries WHERE idempotency_key = p_idempotency_key;
  IF FOUND THEN
    RETURN v_entry_id;
  END IF;

  v_entry_id := gen_random_uuid();
  INSERT INTO core_ledger.journal_entries (
    entry_id, tenant_id, counterparty_org_id, idempotency_key, pa_order_id, trip_id,
    settlement_track, currency_code, minor_unit_exponent, entry_state, parent_entry_id,
    reverses_entry_id, tax_rule_snapshot_id, traceparent
  ) VALUES (
    v_entry_id, p_tenant_id, p_counterparty_org_id, p_idempotency_key, p_pa_order_id, p_trip_id,
    p_settlement_track, p_currency_code, p_minor_unit_exponent, p_entry_state, p_parent_entry_id,
    p_reverses_entry_id, p_tax_rule_snapshot_id, p_traceparent
  );

  FOR v_leg IN
    SELECT (x->>'account_id')::text AS account_id,
           (x->>'direction')::smallint AS direction,
           (x->>'amount_minor')::bigint AS amount_minor
    FROM jsonb_array_elements(p_legs) AS x
    ORDER BY (x->>'account_id')::text
  LOOP
    SELECT * INTO v_acct FROM core_ledger.accounts WHERE account_id = v_leg.account_id FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'LEDGER_ACCOUNT_NOT_FOUND: %', v_leg.account_id;
    END IF;
    IF NOT v_ops THEN
      IF v_acct.owner_org_id IS NOT NULL AND v_acct.owner_org_id <> p_tenant_id AND v_acct.owner_org_id IS DISTINCT FROM p_counterparty_org_id THEN
        RAISE EXCEPTION 'FORBIDDEN_LEDGER_THIRD_PARTY_ACCOUNT: %', v_leg.account_id;
      END IF;
      IF v_acct.account_id LIKE '%:trips:%' AND position(p_trip_id::text in v_acct.account_id) = 0 THEN
        RAISE EXCEPTION 'FORBIDDEN_LEDGER_CROSS_TRIP_ACCOUNT: %', v_leg.account_id;
      END IF;
    END IF;
    INSERT INTO core_ledger.postings (
      tenant_id, counterparty_org_id, entry_id, account_id, direction, amount_minor, currency_code, minor_unit_exponent
    ) VALUES (
      p_tenant_id, p_counterparty_org_id, v_entry_id, v_leg.account_id, v_leg.direction, v_leg.amount_minor, p_currency_code, p_minor_unit_exponent
    );

    IF p_entry_state = 'INFLIGHT' THEN
      UPDATE core_ledger.accounts
      SET pending_debit_minor = pending_debit_minor + CASE WHEN v_leg.direction = -1 THEN v_leg.amount_minor ELSE 0 END,
          pending_credit_minor = pending_credit_minor + CASE WHEN v_leg.direction = 1 THEN v_leg.amount_minor ELSE 0 END
      WHERE account_id = v_leg.account_id;
    ELSE
      UPDATE core_ledger.accounts
      SET posted_balance_minor = posted_balance_minor + (v_leg.direction * v_leg.amount_minor)
      WHERE account_id = v_leg.account_id;
    END IF;
  END LOOP;

  RETURN v_entry_id;
END;
$$;

-- Audited Ledger Commit RPC (locks accounts deterministically in lexical order; idempotent against already-finalized entries)
CREATE OR REPLACE FUNCTION core_ledger.commit_inflight_entry(p_entry_id uuid, p_new_state text DEFAULT 'COMMITTED')
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core_ledger, core_auth AS $$
DECLARE
  v_caller uuid := core_auth.require_tenant_id();
  v_entry core_ledger.journal_entries%ROWTYPE;
  v_rec RECORD;
BEGIN
  IF p_new_state NOT IN ('COMMITTED', 'REVERSED') THEN
    RAISE EXCEPTION 'INVALID_TARGET_STATE';
  END IF;
  SELECT * INTO v_entry FROM core_ledger.journal_entries WHERE entry_id = p_entry_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'ENTRY_NOT_FOUND';
  END IF;
  IF v_caller <> v_entry.tenant_id AND (v_entry.counterparty_org_id IS NULL OR v_caller <> v_entry.counterparty_org_id) AND NOT core_auth.is_platform_ops() THEN
    RAISE EXCEPTION 'FORBIDDEN_LEDGER_COMMIT';
  END IF;
  IF v_entry.entry_state <> 'INFLIGHT' THEN
    IF v_entry.entry_state = p_new_state THEN
      RETURN p_entry_id;
    END IF;
    RAISE EXCEPTION 'LEDGER_ENTRY_IMMUTABLE: entry % already finalized as %', p_entry_id, v_entry.entry_state;
  END IF;

  FOR v_rec IN
    SELECT p.account_id, p.direction, p.amount_minor
    FROM core_ledger.postings p
    WHERE p.entry_id = p_entry_id
    ORDER BY p.account_id
  LOOP
    PERFORM 1 FROM core_ledger.accounts WHERE account_id = v_rec.account_id FOR UPDATE;
    IF p_new_state = 'COMMITTED' THEN
      UPDATE core_ledger.accounts
      SET posted_balance_minor = posted_balance_minor + (v_rec.direction * v_rec.amount_minor),
          pending_debit_minor = GREATEST(0, pending_debit_minor - CASE WHEN v_rec.direction = -1 THEN v_rec.amount_minor ELSE 0 END),
          pending_credit_minor = GREATEST(0, pending_credit_minor - CASE WHEN v_rec.direction = 1 THEN v_rec.amount_minor ELSE 0 END)
      WHERE account_id = v_rec.account_id;
    ELSE
      UPDATE core_ledger.accounts
      SET pending_debit_minor = GREATEST(0, pending_debit_minor - CASE WHEN v_rec.direction = -1 THEN v_rec.amount_minor ELSE 0 END),
          pending_credit_minor = GREATEST(0, pending_credit_minor - CASE WHEN v_rec.direction = 1 THEN v_rec.amount_minor ELSE 0 END)
      WHERE account_id = v_rec.account_id;
    END IF;
  END LOOP;

  UPDATE core_ledger.journal_entries SET entry_state = p_new_state WHERE entry_id = p_entry_id;
  RETURN p_entry_id;
END;
$$;

-- HMAC-verified PA Webhook Commit RPC (executes without tenant user JWT)
CREATE OR REPLACE FUNCTION core_ledger.commit_pa_webhook_by_order(p_pa_order_id text, p_new_state text DEFAULT 'COMMITTED')
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core_ledger AS $$
DECLARE
  v_entry core_ledger.journal_entries%ROWTYPE;
  v_rec RECORD;
BEGIN
  IF p_new_state NOT IN ('COMMITTED', 'REVERSED') THEN
    RAISE EXCEPTION 'INVALID_TARGET_STATE';
  END IF;
  SELECT * INTO v_entry FROM core_ledger.journal_entries WHERE pa_order_id = p_pa_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'PA_ORDER_ENTRY_NOT_FOUND';
  END IF;
  IF v_entry.entry_state <> 'INFLIGHT' THEN
    IF v_entry.entry_state = p_new_state THEN
      RETURN v_entry.entry_id;
    END IF;
    RAISE EXCEPTION 'LEDGER_ENTRY_IMMUTABLE: pa_order_id % already finalized as %', p_pa_order_id, v_entry.entry_state;
  END IF;

  FOR v_rec IN
    SELECT p.account_id, p.direction, p.amount_minor
    FROM core_ledger.postings p
    WHERE p.entry_id = v_entry.entry_id
    ORDER BY p.account_id
  LOOP
    PERFORM 1 FROM core_ledger.accounts WHERE account_id = v_rec.account_id FOR UPDATE;
    IF p_new_state = 'COMMITTED' THEN
      UPDATE core_ledger.accounts
      SET posted_balance_minor = posted_balance_minor + (v_rec.direction * v_rec.amount_minor),
          pending_debit_minor = GREATEST(0, pending_debit_minor - CASE WHEN v_rec.direction = -1 THEN v_rec.amount_minor ELSE 0 END),
          pending_credit_minor = GREATEST(0, pending_credit_minor - CASE WHEN v_rec.direction = 1 THEN v_rec.amount_minor ELSE 0 END)
      WHERE account_id = v_rec.account_id;
    ELSE
      UPDATE core_ledger.accounts
      SET pending_debit_minor = GREATEST(0, pending_debit_minor - CASE WHEN v_rec.direction = -1 THEN v_rec.amount_minor ELSE 0 END),
          pending_credit_minor = GREATEST(0, pending_credit_minor - CASE WHEN v_rec.direction = 1 THEN v_rec.amount_minor ELSE 0 END)
      WHERE account_id = v_rec.account_id;
    END IF;
  END LOOP;

  UPDATE core_ledger.journal_entries SET entry_state = p_new_state WHERE entry_id = v_entry.entry_id;
  RETURN v_entry.entry_id;
END;
$$;

CREATE TABLE core_ledger.freight_invoices (
  invoice_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  trip_id uuid NOT NULL,
  issuer_org_id uuid NOT NULL,
  invoice_number text NOT NULL,
  gst_mode text NOT NULL CHECK (gst_mode IN ('GTA_5_RCM', 'GTA_5_FCM_NO_ITC', 'GTA_18_FCM_ITC', 'MULTIMODAL_5', 'MULTIMODAL_18', 'PLATFORM_18')),
  irp_irn text,
  gta_rule48_exempt boolean NOT NULL,
  total_minor bigint NOT NULL CHECK (total_minor >= 0),
  currency_code char(3) NOT NULL DEFAULT 'INR',
  minor_unit_exponent smallint NOT NULL DEFAULT 2,
  tax_rule_snapshot_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE core_ledger.freight_invoices ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_ledger.freight_invoices FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_invoices_select ON core_ledger.freight_invoices FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR issuer_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_invoices_insert ON core_ledger.freight_invoices FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id() OR issuer_org_id = core_auth.require_tenant_id());

CREATE TABLE core_ledger.three_way_audits (
  audit_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  counterparty_org_id uuid NOT NULL,
  trip_id uuid NOT NULL UNIQUE,
  envelope_id uuid NOT NULL,
  invoice_id uuid NOT NULL REFERENCES core_ledger.freight_invoices(invoice_id),
  evidence_grade char(2) NOT NULL CHECK (evidence_grade IN ('E3', 'E4', 'E5')),
  audit_status text NOT NULL CHECK (audit_status IN ('MATCHED', 'HOLD_DISPUTE', 'MEMO_ADJUSTED')),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE core_ledger.three_way_audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_ledger.three_way_audits FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_audits_select ON core_ledger.three_way_audits FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR counterparty_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_audits_write ON core_ledger.three_way_audits FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_audits_update ON core_ledger.three_way_audits FOR UPDATE
  USING (tenant_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops())
  WITH CHECK (tenant_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

CREATE TABLE core_ledger.payout_batches (
  batch_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  carrier_org_id uuid NOT NULL,
  bank_account_id uuid NOT NULL,
  settlement_track text NOT NULL CHECK (settlement_track IN ('PA_ESCROW', 'OFF_ESCROW_UTR')),
  total_minor bigint NOT NULL CHECK (total_minor > 0),
  pa_batch_ref text,
  status text NOT NULL CHECK (status IN ('STAGED', 'SUBMITTED', 'SETTLED', 'FAILED')),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE core_ledger.payout_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_ledger.payout_batches FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_payouts_select ON core_ledger.payout_batches FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR carrier_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_payouts_ops_write ON core_ledger.payout_batches FOR ALL
  USING (core_auth.is_platform_ops())
  WITH CHECK (core_auth.is_platform_ops());

CREATE TABLE core_ledger.utr_reconciliations (
  utr_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  counterparty_org_id uuid NOT NULL,
  trip_id uuid NOT NULL,
  utr_reference text NOT NULL UNIQUE,
  paid_minor bigint NOT NULL CHECK (paid_minor > 0),
  currency_code char(3) NOT NULL DEFAULT 'INR',
  minor_unit_exponent smallint NOT NULL DEFAULT 2,
  recorded_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE core_ledger.utr_reconciliations ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_ledger.utr_reconciliations FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_utr_select ON core_ledger.utr_reconciliations FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR counterparty_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_utr_insert ON core_ledger.utr_reconciliations FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id() OR counterparty_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

CREATE TABLE core_ledger.disputes (
  dispute_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  counterparty_org_id uuid NOT NULL,
  trip_id uuid NOT NULL,
  held_minor bigint NOT NULL CHECK (held_minor >= 0),
  reason_code text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'RESOLVED_MEMO', 'DISMISSED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
ALTER TABLE core_ledger.disputes ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_ledger.disputes FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_disputes_select ON core_ledger.disputes FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR counterparty_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_disputes_open ON core_ledger.disputes FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id() OR counterparty_org_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());
CREATE POLICY rls_disputes_ops_resolve ON core_ledger.disputes FOR UPDATE
  USING (core_auth.is_platform_ops())
  WITH CHECK (core_auth.is_platform_ops());

CREATE TABLE core_ledger.reconciliation_runs (
  run_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  executed_at timestamptz NOT NULL DEFAULT now(),
  source1_freight_total_minor bigint NOT NULL,
  source2_ledger_liability_minor bigint NOT NULL,
  source3_pa_bank_balance_minor bigint NOT NULL,
  source4_custody_verified_count integer NOT NULL,
  escrow_drift_minor bigint NOT NULL,
  status text NOT NULL CHECK (status IN ('HEALTHY_ZERO_DRIFT', 'P1_DRIFT_DETECTED', 'FAILED'))
);
ALTER TABLE core_ledger.reconciliation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE core_ledger.reconciliation_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_recon_ops_read ON core_ledger.reconciliation_runs FOR SELECT
  USING (core_auth.is_platform_ops());

-- ============================================================================
-- 9. TELEMETRY (Level 3): Monthly Partitioned Pings + Quarantine (FORCE RLS, BRIN)
-- ============================================================================
CREATE TABLE telemetry.vehicle_latest_positions (
  vehicle_id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  trip_id uuid,
  lat double precision NOT NULL,
  lon double precision NOT NULL,
  speed_kmh real NOT NULL CHECK (speed_kmh >= 0 AND speed_kmh <= 200),
  recorded_utc timestamptz NOT NULL,
  ingest_utc timestamptz NOT NULL DEFAULT now(),
  source_type text NOT NULL CHECK (source_type IN ('DRIVER_APP', 'CARRIER_WEBHOOK')),
  e_tier char(2) NOT NULL DEFAULT 'E3' CHECK (e_tier IN ('E0', 'E2', 'E3', 'E4'))
);
ALTER TABLE telemetry.vehicle_latest_positions ENABLE ROW LEVEL SECURITY;
ALTER TABLE telemetry.vehicle_latest_positions FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_latest_pos_select ON telemetry.vehicle_latest_positions FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR (trip_id IS NOT NULL AND core_exec.is_trip_participant(trip_id)) OR core_auth.is_platform_ops());
CREATE POLICY rls_latest_pos_insert ON telemetry.vehicle_latest_positions FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id());
CREATE POLICY rls_latest_pos_update ON telemetry.vehicle_latest_positions FOR UPDATE
  USING (tenant_id = core_auth.require_tenant_id())
  WITH CHECK (tenant_id = core_auth.require_tenant_id());

CREATE TABLE telemetry.telemetry_pings (
  ping_id uuid NOT NULL DEFAULT gen_random_uuid(),
  recorded_date date NOT NULL,
  device_id text NOT NULL,
  trip_id uuid,
  tenant_id uuid NOT NULL,
  lat double precision NOT NULL,
  lon double precision NOT NULL,
  speed_kmh real NOT NULL CHECK (speed_kmh >= 0 AND speed_kmh <= 200),
  source_type text NOT NULL CHECK (source_type IN ('DRIVER_APP', 'CARRIER_WEBHOOK')),
  e_tier char(2) NOT NULL DEFAULT 'E3' CHECK (e_tier IN ('E0', 'E2', 'E3', 'E4')),
  recorded_utc timestamptz NOT NULL,
  ingest_utc timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT chk_ping_date_utc CHECK (recorded_date = (recorded_utc AT TIME ZONE 'UTC')::date),
  PRIMARY KEY (device_id, recorded_utc, recorded_date)
) PARTITION BY RANGE (recorded_date);

CREATE TABLE telemetry.telemetry_pings_2026_11 PARTITION OF telemetry.telemetry_pings
  FOR VALUES FROM ('2026-11-01') TO ('2026-12-01');
CREATE TABLE telemetry.telemetry_pings_2026_12 PARTITION OF telemetry.telemetry_pings
  FOR VALUES FROM ('2026-12-01') TO ('2027-01-01');
CREATE TABLE telemetry.telemetry_pings_2027_01 PARTITION OF telemetry.telemetry_pings
  FOR VALUES FROM ('2027-01-01') TO ('2027-02-01');
CREATE TABLE telemetry.telemetry_pings_2027_02 PARTITION OF telemetry.telemetry_pings
  FOR VALUES FROM ('2027-02-01') TO ('2027-03-01');
CREATE INDEX idx_telemetry_pings_brin ON telemetry.telemetry_pings USING brin (recorded_utc);

ALTER TABLE telemetry.telemetry_pings ENABLE ROW LEVEL SECURITY;
ALTER TABLE telemetry.telemetry_pings FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_pings_select ON telemetry.telemetry_pings FOR SELECT
  USING (tenant_id = core_auth.require_tenant_id() OR (trip_id IS NOT NULL AND core_exec.is_trip_participant(trip_id)) OR core_auth.is_platform_ops());
CREATE POLICY rls_pings_insert ON telemetry.telemetry_pings FOR INSERT
  WITH CHECK (tenant_id = core_auth.require_tenant_id());

CREATE TABLE telemetry.telemetry_quarantine (
  quarantine_ping_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL,
  device_id text NOT NULL,
  trip_id uuid,
  recorded_utc timestamptz NOT NULL,
  raw_payload jsonb NOT NULL,
  reason text NOT NULL CHECK (reason IN ('FUTURE_SKEW', 'OUT_OF_WINDOW', 'INVALID_SPEED')),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE telemetry.telemetry_quarantine ENABLE ROW LEVEL SECURITY;
ALTER TABLE telemetry.telemetry_quarantine FORCE ROW LEVEL SECURITY;
CREATE POLICY rls_tel_quarantine_tenant ON telemetry.telemetry_quarantine
  USING (tenant_id = core_auth.require_tenant_id() OR core_auth.is_platform_ops());

CREATE VIEW telemetry.v_tenant_pings WITH (security_invoker = true) AS
SELECT ping_id, recorded_date, device_id, trip_id, tenant_id, lat, lon, speed_kmh, source_type, e_tier, recorded_utc
FROM telemetry.telemetry_pings
WHERE tenant_id = core_auth.require_tenant_id() OR (trip_id IS NOT NULL AND core_exec.is_trip_participant(trip_id));

-- Safe monthly partition pre-creator invoked by T011 partition-cron (+60d window)
CREATE OR REPLACE FUNCTION telemetry.ensure_monthly_partition(p_month_start date)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, telemetry AS $$
DECLARE
  v_start date := date_trunc('month', p_month_start)::date;
  v_end date := (date_trunc('month', p_month_start) + interval '1 month')::date;
  v_part_name text := format('telemetry_pings_%s', to_char(v_start, 'YYYY_MM'));
BEGIN
  EXECUTE format(
    'CREATE TABLE IF NOT EXISTS telemetry.%I PARTITION OF telemetry.telemetry_pings FOR VALUES FROM (%L) TO (%L)',
    v_part_name, v_start, v_end
  );
  RETURN v_part_name;
END;
$$;

-- ============================================================================
-- 10. LEAST-PRIVILEGE GRANTS & FUNCTION LOCKS
-- ============================================================================
GRANT USAGE ON SCHEMA core_auth, core_pii, div_fleet, div_trust, div_freight, div_compliance, core_exec, core_ledger, telemetry TO app_runtime;
GRANT SELECT ON core_auth.organizations, core_auth.feature_flags, core_auth.outbox_dlq TO app_runtime;
GRANT SELECT, INSERT, UPDATE ON core_auth.users, core_auth.accounts, core_auth.sessions, core_auth.verifications, core_auth.idempotency_keys TO app_runtime;
GRANT SELECT, INSERT ON core_auth.domain_outbox TO app_runtime;

GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA core_pii, div_fleet, div_trust TO app_runtime;
GRANT SELECT, INSERT, UPDATE ON div_compliance.tds_fy_accumulators, div_compliance.compliance_clearances, div_compliance.eway_bills TO app_runtime;
GRANT SELECT ON div_compliance.tax_rule_snapshots TO app_runtime;

GRANT SELECT, INSERT, UPDATE ON div_freight.transport_orders, div_freight.quotes, div_freight.tenders, div_freight.commercial_envelopes, div_freight.credit_debit_memos TO app_runtime;
GRANT SELECT, INSERT ON div_freight.quote_carrier_offers TO app_runtime; -- Updates go strictly via lock_carrier_offer()
REVOKE ALL ON div_freight.envelope_internal_margins FROM app_runtime;

GRANT SELECT, UPDATE ON core_exec.trips, core_exec.capacity_leases TO app_runtime;
GRANT SELECT, INSERT ON core_exec.trip_participants, core_exec.evidence_records TO app_runtime;
GRANT USAGE, SELECT ON SEQUENCE core_exec.fencing_token_seq TO app_runtime;

GRANT SELECT ON core_ledger.accounts, core_ledger.journal_entries, core_ledger.postings, core_ledger.reconciliation_runs TO app_runtime;
GRANT SELECT, INSERT ON core_ledger.freight_invoices, core_ledger.utr_reconciliations TO app_runtime;
GRANT SELECT, INSERT, UPDATE ON core_ledger.three_way_audits, core_ledger.payout_batches, core_ledger.disputes TO app_runtime;

GRANT SELECT, INSERT ON telemetry.telemetry_pings, telemetry.telemetry_quarantine TO app_runtime;
GRANT SELECT, INSERT, UPDATE ON telemetry.vehicle_latest_positions TO app_runtime;
GRANT SELECT ON telemetry.v_tenant_pings TO app_runtime;

REVOKE ALL ON FUNCTION core_auth.is_carrier_or_3pl() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_auth.is_carrier_or_3pl() TO app_runtime;
REVOKE ALL ON FUNCTION core_auth.resolve_session_by_token(char(64)) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_auth.resolve_session_by_token(char(64)) TO app_runtime;
REVOKE ALL ON FUNCTION core_auth.resolve_user_for_login(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_auth.resolve_user_for_login(text) TO app_runtime;
REVOKE ALL ON FUNCTION core_auth.onboard_organization(text, char(2), uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_auth.onboard_organization(text, char(2), uuid, text, text) TO app_runtime;
REVOKE ALL ON FUNCTION core_auth.create_auth_session(uuid, uuid, char(64), timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_auth.create_auth_session(uuid, uuid, char(64), timestamptz) TO app_runtime;
REVOKE ALL ON FUNCTION core_auth.issue_verification_otp(uuid, text, uuid, char(64), integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_auth.issue_verification_otp(uuid, text, uuid, char(64), integer) TO app_runtime;
REVOKE ALL ON FUNCTION core_auth.verify_verification_otp(uuid, text, uuid, char(64)) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_auth.verify_verification_otp(uuid, text, uuid, char(64)) TO app_runtime;
REVOKE ALL ON FUNCTION div_fleet.get_carrier_payout_eligibility(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION div_fleet.get_carrier_payout_eligibility(uuid) TO app_runtime;
REVOKE ALL ON FUNCTION div_compliance.update_clearance_status(uuid, text, text, uuid, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION div_compliance.update_clearance_status(uuid, text, text, uuid, timestamptz) TO app_runtime;
REVOKE ALL ON FUNCTION div_freight.lock_carrier_offer(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION div_freight.lock_carrier_offer(uuid, integer) TO app_runtime;
REVOKE ALL ON FUNCTION div_freight.record_internal_margin(uuid, bigint, bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION div_freight.record_internal_margin(uuid, bigint, bigint) TO app_runtime;
REVOKE ALL ON FUNCTION div_freight.create_rescue_order(uuid, double precision, double precision, timestamptz, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION div_freight.create_rescue_order(uuid, double precision, double precision, timestamptz, timestamptz, text) TO app_runtime;
REVOKE ALL ON FUNCTION core_exec.award_tender_and_create_trip(uuid, integer, uuid, uuid, uuid, char(1), char(64), char(64), char(64), char(64), text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_exec.award_tender_and_create_trip(uuid, integer, uuid, uuid, uuid, char(1), char(64), char(64), char(64), char(64), text, text, text) TO app_runtime;
REVOKE ALL ON FUNCTION core_exec.transition_trip_state(uuid, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_exec.transition_trip_state(uuid, integer, text, text) TO app_runtime;
REVOKE ALL ON FUNCTION core_exec.lookup_trip_by_ro_token(char(64)) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_exec.lookup_trip_by_ro_token(char(64)) TO app_runtime;
REVOKE ALL ON FUNCTION core_exec.lookup_trip_by_pod_token(char(64)) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_exec.lookup_trip_by_pod_token(char(64)) TO app_runtime;
REVOKE ALL ON FUNCTION core_exec.unlock_pod_pin(char(64), char(64)) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_exec.unlock_pod_pin(char(64), char(64)) TO app_runtime;
REVOKE ALL ON FUNCTION core_exec.verify_and_consume_pod(char(64), char(64), text, char(64), text, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_exec.verify_and_consume_pod(char(64), char(64), text, char(64), text, integer, text, text) TO app_runtime;
REVOKE ALL ON FUNCTION core_exec.rotate_handoff_lease(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_exec.rotate_handoff_lease(uuid, uuid) TO app_runtime;
REVOKE ALL ON FUNCTION core_ledger.bootstrap_org_accounts(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_ledger.bootstrap_org_accounts(uuid, text) TO app_runtime;
REVOKE ALL ON FUNCTION core_ledger.bootstrap_trip_accounts(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_ledger.bootstrap_trip_accounts(uuid, uuid, uuid) TO app_runtime;
REVOKE ALL ON FUNCTION core_ledger.post_balanced_entry(uuid, uuid, text, uuid, text, char(3), smallint, text, uuid, uuid, uuid, text, text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_ledger.post_balanced_entry(uuid, uuid, text, uuid, text, char(3), smallint, text, uuid, uuid, uuid, text, text, jsonb) TO app_runtime;
REVOKE ALL ON FUNCTION core_ledger.commit_inflight_entry(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_ledger.commit_inflight_entry(uuid, text) TO app_runtime;
REVOKE ALL ON FUNCTION core_ledger.commit_pa_webhook_by_order(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core_ledger.commit_pa_webhook_by_order(text, text) TO app_runtime;
REVOKE ALL ON FUNCTION telemetry.ensure_monthly_partition(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION telemetry.ensure_monthly_partition(date) TO app_platform_worker;

GRANT ALL ON SCHEMA core_auth, core_pii, div_fleet, div_trust, div_freight, div_compliance, core_exec, core_ledger, telemetry TO app_platform_worker;
GRANT ALL PRIVILEGES ON ALL TABLES IN SCHEMA core_auth, core_pii, div_fleet, div_trust, div_freight, div_compliance, core_exec, core_ledger, telemetry TO app_platform_worker;
GRANT ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA core_auth, core_exec, core_ledger TO app_platform_worker;
