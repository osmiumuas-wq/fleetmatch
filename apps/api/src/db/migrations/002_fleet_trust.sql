-- FleetMatch Ω — 002 Fleet Network (Division 2) and TrustGraph & Privacy (Division 19)

-- ------------------------------------------------------------------ vehicles & drivers
CREATE TABLE fleet.vehicles (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES core.orgs(id),
  registration_no text NOT NULL,
  vehicle_class text NOT NULL,
  body_type text NOT NULL DEFAULT 'CLOSED' CHECK (body_type IN ('OPEN','CLOSED','REEFER','TANKER','FLATBED')),
  make text,
  model text,
  year smallint,
  capacity_kg integer NOT NULL,
  gvw_kg integer NOT NULL,
  fuel_type text NOT NULL DEFAULT 'DIESEL' CHECK (fuel_type IN ('DIESEL','CNG','LNG','ELECTRIC')),
  ownership text NOT NULL DEFAULT 'OWNED' CHECK (ownership IN ('OWNED','LEASED','ATTACHED')),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','MAINTENANCE','INACTIVE','REMOVED')),
  home_base text,
  odometer_km integer NOT NULL DEFAULT 0,
  gps_device_id text,
  fastag_id text,
  next_service_due_km integer,
  next_service_due_at date,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
-- Identity-misuse control: one registration can be active on only one carrier at a time.
CREATE UNIQUE INDEX vehicles_reg_active_uq ON fleet.vehicles (upper(replace(registration_no, ' ', ''))) WHERE status <> 'REMOVED';
CREATE INDEX vehicles_org_idx ON fleet.vehicles (org_id);

-- Yes/no identity check across tenants without exposing the other tenant's row.
CREATE OR REPLACE FUNCTION fleet.registration_active_elsewhere(p_reg text, p_org uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
  SELECT EXISTS (SELECT 1 FROM fleet.vehicles WHERE upper(replace(registration_no, ' ', '')) = p_reg AND status <> 'REMOVED' AND org_id <> p_org)
$$;
GRANT EXECUTE ON FUNCTION fleet.registration_active_elsewhere(text, uuid) TO fm_app;
CREATE TRIGGER vehicles_touch BEFORE UPDATE ON fleet.vehicles FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_org_rls('fleet.vehicles');

CREATE TABLE fleet.drivers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES core.orgs(id),
  user_id uuid,
  name text NOT NULL,
  phone_hash text,
  phone_masked text,
  phone_vault_id uuid,
  dl_masked text,
  dl_vault_id uuid,
  dl_valid_to date,
  dl_class text NOT NULL DEFAULT 'TRANSPORT',
  hazmat_endorsed boolean NOT NULL DEFAULT false,
  languages text[] NOT NULL DEFAULT '{en}',
  experience_years smallint,
  home_base text,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ON_LEAVE','INACTIVE')),
  rating_avg numeric(3,2),
  rating_count integer NOT NULL DEFAULT 0,
  safety_score integer NOT NULL DEFAULT 80 CHECK (safety_score BETWEEN 0 AND 100),
  device_pubkey text,
  device_alg text,
  device_id uuid,
  device_session_seq integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX drivers_org_idx ON fleet.drivers (org_id);
CREATE UNIQUE INDEX drivers_user_uq ON fleet.drivers (user_id) WHERE user_id IS NOT NULL;
CREATE TRIGGER drivers_touch BEFORE UPDATE ON fleet.drivers FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_org_rls('fleet.drivers');

CREATE TABLE fleet.devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  driver_id uuid NOT NULL REFERENCES fleet.drivers(id),
  pubkey text NOT NULL,
  alg text NOT NULL CHECK (alg IN ('Ed25519','ES256')),
  label text,
  registered_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
SELECT app.enable_org_rls('fleet.devices');

CREATE TABLE fleet.maintenance_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicles(id),
  kind text NOT NULL CHECK (kind IN ('SERVICE','REPAIR','TYRE','BATTERY','INSPECTION','ACCIDENT')),
  odometer_km integer,
  cost_minor bigint NOT NULL DEFAULT 0,
  vendor text,
  notes text,
  performed_at date NOT NULL DEFAULT current_date,
  next_due_km integer,
  next_due_at date,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX maintenance_vehicle_idx ON fleet.maintenance_records (vehicle_id, performed_at DESC);
SELECT app.enable_org_rls('fleet.maintenance_records');

CREATE TABLE fleet.fuel_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicles(id),
  driver_id uuid,
  trip_id uuid,
  litres numeric(10,2) NOT NULL CHECK (litres > 0),
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  odometer_km integer NOT NULL,
  station text,
  filled_at timestamptz NOT NULL DEFAULT now(),
  receipt_file_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX fuel_vehicle_idx ON fleet.fuel_logs (vehicle_id, filled_at DESC);
SELECT app.enable_org_rls('fleet.fuel_logs');

-- ------------------------------------------------------------------ TrustGraph credentials (P10)
CREATE TABLE trust.credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  subject_type text NOT NULL CHECK (subject_type IN ('ORG','VEHICLE','DRIVER','SERVICE_POINT')),
  subject_id uuid NOT NULL,
  type text NOT NULL,
  number_masked text,
  number_vault_id uuid,
  issuer text,
  valid_from date,
  valid_to date,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','VERIFIED','REJECTED','EXPIRED','REVOKED')),
  verification_tier text NOT NULL DEFAULT 'E0' CHECK (verification_tier IN ('E0','E1','E2','E3','E4','E5')),
  source text NOT NULL DEFAULT 'SELF_DECLARED',
  verified_at timestamptz,
  ttl_expires_at timestamptz,
  evidence_hash text,
  file_id uuid,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- P10: a verified credential must carry evidence and an expiry policy.
  CONSTRAINT verified_needs_evidence CHECK (status <> 'VERIFIED' OR (verified_at IS NOT NULL AND ttl_expires_at IS NOT NULL AND evidence_hash IS NOT NULL))
);
CREATE INDEX credentials_subject_idx ON trust.credentials (subject_type, subject_id, type);
CREATE INDEX credentials_expiry_idx ON trust.credentials (valid_to) WHERE status = 'VERIFIED';
CREATE TRIGGER credentials_touch BEFORE UPDATE ON trust.credentials FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_org_rls('trust.credentials');

-- ------------------------------------------------------------------ DPDP vault & crypto-shredding (DEC-007)
CREATE TABLE trust.pii_keys (
  subject_id uuid NOT NULL,
  tier text NOT NULL CHECK (tier IN ('OPERATIONAL_ERASABLE','CGST_72M','LEGAL_HOLD')),
  wrapped_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  destroyed_at timestamptz,
  PRIMARY KEY (subject_id, tier)
);
REVOKE ALL ON trust.pii_keys FROM fm_app;

CREATE TABLE trust.pii_vault (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id uuid NOT NULL,
  tier text NOT NULL,
  field text NOT NULL,
  ciphertext text,
  masked text NOT NULL,
  lookup_hash text,
  structural_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  shredded_at timestamptz
);
CREATE INDEX pii_subject_idx ON trust.pii_vault (subject_id, tier);
REVOKE ALL ON trust.pii_vault FROM fm_app;

CREATE TABLE trust.consents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  purpose text NOT NULL,
  granted boolean NOT NULL,
  notice_version text NOT NULL,
  method text NOT NULL DEFAULT 'APP',
  locale text NOT NULL DEFAULT 'en',
  evidence_hash text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX consents_subject_idx ON trust.consents (subject_id, purpose, created_at DESC);
SELECT app.enable_org_rls('trust.consents');

CREATE TABLE trust.erasure_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  requested_by uuid,
  status text NOT NULL DEFAULT 'RECEIVED' CHECK (status IN ('RECEIVED','DEFERRED_HOLD','COMPLETED')),
  reason text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
SELECT app.enable_org_rls('trust.erasure_requests');

-- ------------------------------------------------------------------ ratings, trust events, appeals
CREATE TABLE trust.ratings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  context_type text NOT NULL CHECK (context_type IN ('TRIP','ORDER')),
  context_id uuid NOT NULL,
  rater_org_id uuid NOT NULL,
  rater_user_id uuid,
  ratee_type text NOT NULL CHECK (ratee_type IN ('ORG','DRIVER')),
  ratee_id uuid NOT NULL,
  ratee_org_id uuid NOT NULL,
  stars smallint NOT NULL CHECK (stars BETWEEN 1 AND 5),
  tags text[] NOT NULL DEFAULT '{}',
  comment text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (context_type, context_id, rater_org_id, ratee_type, ratee_id)
);
ALTER TABLE trust.ratings ENABLE ROW LEVEL SECURITY;
ALTER TABLE trust.ratings FORCE ROW LEVEL SECURITY;
CREATE POLICY ratings_parties ON trust.ratings
  USING (rater_org_id = (SELECT app.org_id()) OR ratee_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()))
  WITH CHECK (rater_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));

-- Explainable, contestable trust: every score movement is an event with a reason (never an opaque AI score).
CREATE TABLE trust.trust_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  subject_type text NOT NULL,
  subject_id uuid NOT NULL,
  kind text NOT NULL,
  delta integer NOT NULL,
  reason text NOT NULL,
  ref_type text,
  ref_id text,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','UNDER_APPEAL','REVERSED')),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX trust_events_subject_idx ON trust.trust_events (subject_type, subject_id, created_at DESC);
SELECT app.enable_org_rls('trust.trust_events');

CREATE TABLE trust.appeals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  event_id uuid REFERENCES trust.trust_events(id),
  subject text NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','ACCEPTED','REJECTED')),
  resolution text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_by uuid,
  resolved_at timestamptz
);
SELECT app.enable_org_rls('trust.appeals');
