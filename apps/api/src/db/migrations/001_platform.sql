-- FleetMatch Ω — 001 platform kernel
-- Schemas follow single-writer module ownership (constitution DEC-002).
-- Request transactions run as role fm_app under FORCE ROW LEVEL SECURITY (P7);
-- the owner role (superuser or BYPASSRLS) is used only by migrations and system jobs.

CREATE EXTENSION IF NOT EXISTS btree_gist;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'fm_app') THEN
    CREATE ROLE fm_app NOLOGIN NOINHERIT NOBYPASSRLS;
  END IF;
  BEGIN
    EXECUTE format('GRANT fm_app TO %I', current_user);
  EXCEPTION WHEN OTHERS THEN NULL;
  END;
END $$;

CREATE SCHEMA IF NOT EXISTS app;
CREATE SCHEMA IF NOT EXISTS core;
CREATE SCHEMA IF NOT EXISTS fleet;
CREATE SCHEMA IF NOT EXISTS trust;
CREATE SCHEMA IF NOT EXISTS freight;
CREATE SCHEMA IF NOT EXISTS exec;
CREATE SCHEMA IF NOT EXISTS compliance;
CREATE SCHEMA IF NOT EXISTS ledger;
CREATE SCHEMA IF NOT EXISTS market;
CREATE SCHEMA IF NOT EXISTS care;
CREATE SCHEMA IF NOT EXISTS risk;
CREATE SCHEMA IF NOT EXISTS intel;
CREATE SCHEMA IF NOT EXISTS support;

GRANT USAGE ON SCHEMA app, core, fleet, trust, freight, exec, compliance, ledger, market, care, risk, intel, support TO fm_app;

-- Every table created later by the owner is readable/writable by fm_app unless explicitly revoked;
-- RLS policies decide which rows.
ALTER DEFAULT PRIVILEGES IN SCHEMA core, fleet, trust, freight, exec, compliance, ledger, market, care, risk, intel, support
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO fm_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA core, fleet, trust, freight, exec, compliance, ledger, market, care, risk, intel, support
  GRANT USAGE, SELECT ON SEQUENCES TO fm_app;

-- ------------------------------------------------------------------ tenant context (fail-loud)
-- current_setting without missing_ok raises 42704 when the GUC was never set, and an empty
-- string left behind by a pooled connection raises 22P02 on the uuid cast. Both fail closed.
CREATE OR REPLACE FUNCTION app.org_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT current_setting('app.org_id')::uuid $$;

CREATE OR REPLACE FUNCTION app.user_id() RETURNS uuid LANGUAGE sql STABLE AS
$$ SELECT nullif(current_setting('app.user_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION app.org_type() RETURNS text LANGUAGE sql STABLE AS
$$ SELECT coalesce(current_setting('app.org_type', true), '') $$;

CREATE OR REPLACE FUNCTION app.is_platform() RETURNS boolean LANGUAGE sql STABLE AS
$$ SELECT coalesce(current_setting('app.platform', true), '') = 'on' $$;

CREATE OR REPLACE FUNCTION app.enable_org_rls(tbl regclass, col text DEFAULT 'org_id') RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
  EXECUTE format('DROP POLICY IF EXISTS org_isolation ON %s', tbl);
  EXECUTE format(
    'CREATE POLICY org_isolation ON %s USING (%I = (SELECT app.org_id()) OR (SELECT app.is_platform())) WITH CHECK (%I = (SELECT app.org_id()) OR (SELECT app.is_platform()))',
    tbl, col, col);
END $$;

CREATE OR REPLACE FUNCTION app.touch_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

CREATE OR REPLACE FUNCTION app.forbid_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_RECORD: % on %.% is append-only', TG_OP, TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = 'P0001';
END $$;

-- ------------------------------------------------------------------ organisations & identity
CREATE TABLE core.orgs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type text NOT NULL CHECK (type IN ('SHIPPER','CARRIER','BROKER','PARTNER','PLATFORM')),
  name text NOT NULL,
  legal_name text,
  slug text NOT NULL UNIQUE,
  gstin text,
  pan_masked text,
  country char(2) NOT NULL DEFAULT 'IN',
  state text,
  city text,
  place_code text,
  timezone text NOT NULL DEFAULT 'Asia/Kolkata',
  currency char(3) NOT NULL DEFAULT 'INR',
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PENDING_VERIFICATION','SUSPENDED')),
  kyc_status text NOT NULL DEFAULT 'UNVERIFIED' CHECK (kyc_status IN ('UNVERIFIED','PENDING','VERIFIED','REJECTED')),
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  trust_score integer NOT NULL DEFAULT 60 CHECK (trust_score BETWEEN 0 AND 100),
  rating_avg numeric(3,2),
  rating_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER orgs_touch BEFORE UPDATE ON core.orgs FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
ALTER TABLE core.orgs ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.orgs FORCE ROW LEVEL SECURITY;
-- Organisation directory (name, rating, trust score) is visible to counterparties; only the org itself edits.
CREATE POLICY orgs_read ON core.orgs FOR SELECT USING (true);
CREATE POLICY orgs_write ON core.orgs FOR UPDATE USING (id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
REVOKE INSERT, DELETE ON core.orgs FROM fm_app;

CREATE TABLE core.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text,
  phone_hash text,
  phone_masked text,
  phone_vault_id uuid,
  name text NOT NULL,
  password_hash text,
  locale text NOT NULL DEFAULT 'en',
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','DISABLED')),
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_uq ON core.users (lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX users_phone_uq ON core.users (phone_hash) WHERE phone_hash IS NOT NULL;
CREATE TRIGGER users_touch BEFORE UPDATE ON core.users FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
REVOKE ALL ON core.users FROM fm_app; -- credentials never reachable from tenant-scoped SQL

CREATE TABLE core.memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES core.orgs(id),
  user_id uuid NOT NULL REFERENCES core.users(id),
  role text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INVITED','DISABLED')),
  driver_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, user_id)
);
CREATE INDEX memberships_user_idx ON core.memberships (user_id);
SELECT app.enable_org_rls('core.memberships');

CREATE TABLE core.sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES core.users(id),
  membership_id uuid NOT NULL REFERENCES core.memberships(id),
  token_hash text NOT NULL UNIQUE,
  ip text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX sessions_user_idx ON core.sessions (user_id);
REVOKE ALL ON core.sessions FROM fm_app;

CREATE TABLE core.otp_challenges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  purpose text NOT NULL,
  target_hash text NOT NULL,
  code_hash text NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  context jsonb NOT NULL DEFAULT '{}'::jsonb,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX otp_target_idx ON core.otp_challenges (target_hash, purpose, created_at DESC);
REVOKE ALL ON core.otp_challenges FROM fm_app;

CREATE TABLE core.api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES core.orgs(id),
  name text NOT NULL,
  prefix text NOT NULL,
  key_hash text NOT NULL UNIQUE,
  scopes text[] NOT NULL DEFAULT '{}',
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz,
  expires_at timestamptz,
  revoked_at timestamptz
);
SELECT app.enable_org_rls('core.api_keys');

-- ------------------------------------------------------------------ tamper-evident audit log
CREATE TABLE core.audit_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigint UNIQUE,
  at timestamptz NOT NULL DEFAULT now(),
  org_id uuid,
  actor_user_id uuid,
  actor_org_id uuid,
  actor_type text NOT NULL DEFAULT 'USER',
  action text NOT NULL,
  entity_type text,
  entity_id text,
  summary text,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  ip text,
  prev_hash text,
  hash text
);
CREATE INDEX audit_org_idx ON core.audit_log (org_id, at DESC);
CREATE INDEX audit_entity_idx ON core.audit_log (entity_type, entity_id);

-- SECURITY DEFINER: the chain head must be read across all tenants, not through the caller's RLS view.
CREATE OR REPLACE FUNCTION core.audit_chain() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  last_row record;
BEGIN
  -- Serialise appends so the chain has a single total order.
  PERFORM pg_advisory_xact_lock(7262001);
  SELECT seq, hash INTO last_row FROM core.audit_log ORDER BY seq DESC LIMIT 1;
  NEW.seq := coalesce(last_row.seq, 0) + 1;
  NEW.prev_hash := coalesce(last_row.hash, repeat('0', 64));
  NEW.at := date_trunc('milliseconds', NEW.at);
  NEW.hash := encode(sha256(convert_to(
    NEW.prev_hash || '|' || NEW.seq || '|' || to_char(NEW.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') || '|' ||
    coalesce(NEW.actor_user_id::text, '') || '|' || coalesce(NEW.actor_org_id::text, '') || '|' || NEW.action || '|' ||
    coalesce(NEW.entity_type, '') || '|' || coalesce(NEW.entity_id, '') || '|' || NEW.data::text, 'UTF8')), 'hex');
  RETURN NEW;
END $$;
CREATE TRIGGER audit_chain_ins BEFORE INSERT ON core.audit_log FOR EACH ROW EXECUTE FUNCTION core.audit_chain();
CREATE TRIGGER audit_immutable BEFORE UPDATE OR DELETE ON core.audit_log FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();
ALTER TABLE core.audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_read ON core.audit_log FOR SELECT USING (org_id = (SELECT app.org_id()) OR actor_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
CREATE POLICY audit_insert ON core.audit_log FOR INSERT WITH CHECK (true);

-- Verifies the whole chain (or a suffix) and returns the first broken sequence number, if any.
CREATE OR REPLACE FUNCTION core.verify_audit_chain(p_from bigint DEFAULT 1) RETURNS TABLE(checked bigint, first_broken bigint) LANGUAGE plpgsql AS $$
DECLARE
  r record; prev text; n bigint := 0; broken bigint := NULL; expected text;
BEGIN
  SELECT hash INTO prev FROM core.audit_log WHERE seq = p_from - 1;
  prev := coalesce(prev, repeat('0', 64));
  FOR r IN SELECT * FROM core.audit_log WHERE seq >= p_from ORDER BY seq LOOP
    expected := encode(sha256(convert_to(
      prev || '|' || r.seq || '|' || to_char(r.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') || '|' ||
      coalesce(r.actor_user_id::text, '') || '|' || coalesce(r.actor_org_id::text, '') || '|' || r.action || '|' ||
      coalesce(r.entity_type, '') || '|' || coalesce(r.entity_id, '') || '|' || r.data::text, 'UTF8')), 'hex');
    n := n + 1;
    IF r.prev_hash <> prev OR r.hash <> expected THEN broken := r.seq; EXIT; END IF;
    prev := r.hash;
  END LOOP;
  RETURN QUERY SELECT n, broken;
END $$;

-- ------------------------------------------------------------------ transactional outbox & jobs
CREATE TABLE core.outbox (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial UNIQUE,
  event_type text NOT NULL,
  aggregate_type text NOT NULL,
  aggregate_id text NOT NULL,
  org_ids uuid[] NOT NULL DEFAULT '{}',
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  trace_id text,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DONE','FAILED','DEAD')),
  attempts integer NOT NULL DEFAULT 0,
  available_at timestamptz NOT NULL DEFAULT now(),
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  processed_at timestamptz
);
CREATE INDEX outbox_pending_idx ON core.outbox (available_at, seq) WHERE status = 'PENDING';
REVOKE ALL ON core.outbox FROM fm_app;

CREATE TABLE core.jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  queue text NOT NULL,
  dedupe_key text,
  payload jsonb NOT NULL DEFAULT '{}'::jsonb,
  run_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','RUNNING','DONE','FAILED','DEAD')),
  attempts integer NOT NULL DEFAULT 0,
  max_attempts integer NOT NULL DEFAULT 5,
  locked_until timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
CREATE INDEX jobs_ready_idx ON core.jobs (run_at) WHERE status IN ('PENDING','RUNNING');
CREATE UNIQUE INDEX jobs_dedupe_uq ON core.jobs (queue, dedupe_key) WHERE dedupe_key IS NOT NULL AND status IN ('PENDING','RUNNING');
REVOKE ALL ON core.jobs FROM fm_app;

CREATE TABLE core.idempotency_keys (
  org_id uuid NOT NULL,
  key text NOT NULL,
  method text NOT NULL,
  path text NOT NULL,
  request_hash text NOT NULL,
  response_status integer,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL DEFAULT now() + interval '24 hours',
  PRIMARY KEY (org_id, key)
);
REVOKE ALL ON core.idempotency_keys FROM fm_app;

CREATE TABLE core.feature_flags (
  key text PRIMARY KEY,
  enabled boolean NOT NULL DEFAULT false,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  config_hash text,
  description text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid
);
REVOKE INSERT, UPDATE, DELETE ON core.feature_flags FROM fm_app;

CREATE TABLE core.counters (
  series text PRIMARY KEY,
  value bigint NOT NULL DEFAULT 0
);
REVOKE ALL ON core.counters FROM fm_app;

-- ------------------------------------------------------------------ notifications, files, webhooks
CREATE TABLE core.notifications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  user_id uuid,
  channel text NOT NULL DEFAULT 'IN_APP' CHECK (channel IN ('IN_APP','SMS','WHATSAPP','EMAIL','PUSH')),
  template text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  link text,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  severity text NOT NULL DEFAULT 'INFO' CHECK (severity IN ('INFO','SUCCESS','WARNING','CRITICAL')),
  recipient text,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','SENT','FAILED','READ')),
  created_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  read_at timestamptz
);
CREATE INDEX notifications_user_idx ON core.notifications (org_id, user_id, created_at DESC);
SELECT app.enable_org_rls('core.notifications');

CREATE TABLE core.files (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  owner_user_id uuid,
  purpose text NOT NULL DEFAULT 'DOCUMENT',
  doc_type text,
  title text,
  entity_type text,
  entity_id text,
  filename text NOT NULL,
  content_type text NOT NULL,
  size_bytes bigint NOT NULL,
  sha256 text NOT NULL,
  storage_key text NOT NULL,
  retention_tier text NOT NULL DEFAULT 'OPERATIONAL' CHECK (retention_tier IN ('OPERATIONAL','STATUTORY_72M','LEGAL_HOLD')),
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  deleted_at timestamptz
);
CREATE INDEX files_entity_idx ON core.files (entity_type, entity_id);
SELECT app.enable_org_rls('core.files');

CREATE TABLE core.webhook_endpoints (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES core.orgs(id),
  url text NOT NULL,
  secret text NOT NULL,
  events text[] NOT NULL DEFAULT '{}',
  active boolean NOT NULL DEFAULT true,
  failure_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  disabled_at timestamptz
);
SELECT app.enable_org_rls('core.webhook_endpoints');

CREATE TABLE core.webhook_deliveries (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  endpoint_id uuid NOT NULL REFERENCES core.webhook_endpoints(id),
  org_id uuid NOT NULL,
  event_id uuid NOT NULL,
  event_type text NOT NULL,
  payload jsonb NOT NULL,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DELIVERED','FAILED','DEAD')),
  attempts integer NOT NULL DEFAULT 0,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  response_status integer,
  response_ms integer,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  delivered_at timestamptz
);
CREATE INDEX webhook_deliveries_due_idx ON core.webhook_deliveries (next_attempt_at) WHERE status = 'PENDING';
SELECT app.enable_org_rls('core.webhook_deliveries');
