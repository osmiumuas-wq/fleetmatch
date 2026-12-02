-- FleetMatch Ω — 008 FASTag & tolls, EXIM port/container paperwork, e-challans, regulatory register,
-- per-shipment paperwork profile and the generated/uploaded trip document register.

CREATE SCHEMA IF NOT EXISTS toll;
CREATE SCHEMA IF NOT EXISTS exim;
GRANT USAGE ON SCHEMA toll, exim TO fm_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA toll, exim GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO fm_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA toll, exim GRANT USAGE, SELECT ON SEQUENCES TO fm_app;

-- ------------------------------------------------------------------ FASTag & tolls
CREATE TABLE toll.fastag_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES core.orgs(id),
  vehicle_id uuid NOT NULL UNIQUE REFERENCES fleet.vehicles(id),
  issuer text NOT NULL,
  tag_id text NOT NULL,
  tag_category text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','LOW_BALANCE','BLACKLISTED','HOTLISTED','CLOSED')),
  balance_minor bigint NOT NULL DEFAULT 0,
  low_balance_minor bigint NOT NULL DEFAULT 200000,
  auto_recharge_minor bigint,
  last_synced_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX fastag_org_idx ON toll.fastag_accounts (org_id);
SELECT app.enable_org_rls('toll.fastag_accounts');

CREATE TABLE toll.transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicles(id),
  account_id uuid REFERENCES toll.fastag_accounts(id),
  trip_id uuid,
  plaza_code text NOT NULL,
  plaza_name text NOT NULL,
  highway text,
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  charged_category text NOT NULL,
  vehicle_category text NOT NULL,
  txn_at timestamptz NOT NULL,
  reader_ref text NOT NULL UNIQUE,
  flags text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'POSTED' CHECK (status IN ('POSTED','DISPUTED','REFUNDED','REJECTED','ACCEPTED')),
  dispute_ref text,
  dispute_reason text,
  disputed_at timestamptz,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX toll_txn_vehicle_idx ON toll.transactions (vehicle_id, txn_at DESC);
CREATE INDEX toll_txn_trip_idx ON toll.transactions (trip_id);
CREATE INDEX toll_txn_org_idx ON toll.transactions (org_id, txn_at DESC);
SELECT app.enable_org_rls('toll.transactions');

CREATE TABLE toll.recharges (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  account_id uuid NOT NULL REFERENCES toll.fastag_accounts(id),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  ref text NOT NULL,
  status text NOT NULL DEFAULT 'SUCCESS' CHECK (status IN ('PENDING','SUCCESS','FAILED')),
  auto boolean NOT NULL DEFAULT false,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_org_rls('toll.recharges');

-- ------------------------------------------------------------------ EXIM jobs (port & container paperwork)
-- The customs broker (CHA) assigned to a job works on it too, so every EXIM row carries cha_org_id.
CREATE OR REPLACE FUNCTION app.enable_exim_rls(tbl regclass) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', tbl);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', tbl);
  EXECUTE format('DROP POLICY IF EXISTS exim_parties ON %s', tbl);
  EXECUTE format(
    'CREATE POLICY exim_parties ON %s USING (org_id = (SELECT app.org_id()) OR cha_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform())) WITH CHECK (org_id = (SELECT app.org_id()) OR cha_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()))',
    tbl);
END $$;

CREATE TABLE exim.jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref text NOT NULL UNIQUE,
  org_id uuid NOT NULL REFERENCES core.orgs(id),
  cha_org_id uuid REFERENCES core.orgs(id),
  direction text NOT NULL CHECK (direction IN ('EXPORT','IMPORT')),
  mode text NOT NULL DEFAULT 'FCL' CHECK (mode IN ('FCL','LCL')),
  port_code text NOT NULL,
  inland_place_code text,
  shipping_line text,
  vessel text,
  voyage text,
  booking_no text,
  bl_no text,
  etd timestamptz,
  eta timestamptz,
  cutoffs jsonb NOT NULL DEFAULT '{}'::jsonb,
  incoterm text,
  commodity text,
  hs_code text,
  cargo_type text NOT NULL DEFAULT 'GENERAL',
  cargo_value_minor bigint NOT NULL DEFAULT 0,
  fta_claim boolean NOT NULL DEFAULT false,
  agri boolean NOT NULL DEFAULT false,
  tariff jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','COMPLETED','CANCELLED')),
  shipment_id uuid REFERENCES freight.shipments(id),
  notes text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX exim_jobs_org_idx ON exim.jobs (org_id, created_at DESC);
CREATE INDEX exim_jobs_cha_idx ON exim.jobs (cha_org_id);
SELECT app.enable_exim_rls('exim.jobs');

CREATE TABLE exim.containers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES exim.jobs(id),
  org_id uuid NOT NULL,
  cha_org_id uuid,
  container_no text NOT NULL,
  iso_type text NOT NULL,
  size smallint NOT NULL CHECK (size IN (20, 40, 45)),
  seal_line text,
  seal_customs text,
  rfid_eseal text,
  tare_kg integer,
  cargo_kg integer,
  vgm_kg integer,
  vgm_method smallint CHECK (vgm_method IN (1, 2)),
  vgm_slip_no text,
  vgm_signatory text,
  vgm_at timestamptz,
  status text NOT NULL DEFAULT 'PLANNED',
  last_event text,
  last_event_at timestamptz,
  last_location text,
  trip_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, container_no)
);
CREATE INDEX exim_containers_no_idx ON exim.containers (container_no);
SELECT app.enable_exim_rls('exim.containers');

CREATE TABLE exim.events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES exim.jobs(id),
  container_id uuid REFERENCES exim.containers(id),
  org_id uuid NOT NULL,
  cha_org_id uuid,
  event text NOT NULL,
  at timestamptz NOT NULL,
  location text,
  source text NOT NULL DEFAULT 'MANUAL' CHECK (source IN ('MANUAL','LDB','ICEGATE','LINE','DRIVER','SYSTEM')),
  ref text,
  note text,
  file_id uuid,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX exim_events_job_idx ON exim.events (job_id, at);
CREATE UNIQUE INDEX exim_events_dedupe ON exim.events (job_id, coalesce(container_id, '00000000-0000-0000-0000-000000000000'::uuid), event, source);
SELECT app.enable_exim_rls('exim.events');
CREATE TRIGGER exim_events_immutable BEFORE UPDATE OR DELETE ON exim.events FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();

CREATE TABLE exim.documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES exim.jobs(id),
  container_id uuid REFERENCES exim.containers(id),
  org_id uuid NOT NULL,
  cha_org_id uuid,
  doc_type text NOT NULL,
  number text,
  doc_date date,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','DRAFT','FILED','ASSESSED','DUTY_PAID','CLEARED','ISSUED','SUBMITTED','QUERY','REJECTED')),
  authority_ref text,
  authority_at timestamptz,
  file_id uuid,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX exim_docs_job_idx ON exim.documents (job_id);
SELECT app.enable_exim_rls('exim.documents');

-- ------------------------------------------------------------------ e-challans (traffic fines)
CREATE TABLE compliance.challans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicles(id),
  challan_no text NOT NULL UNIQUE,
  offence text NOT NULL,
  section text,
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  issued_at timestamptz NOT NULL,
  place text,
  state text,
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','PAID','CONTESTED','VIRTUAL_COURT','DISMISSED')),
  source text NOT NULL DEFAULT 'PARIVAHAN',
  driver_id uuid,
  trip_id uuid,
  attribution text,
  recover_from_driver boolean NOT NULL DEFAULT false,
  paid_ref text,
  paid_at timestamptz,
  synced_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX challans_org_idx ON compliance.challans (org_id, issued_at DESC);
SELECT app.enable_org_rls('compliance.challans');

-- ------------------------------------------------------------------ regulatory intelligence register (public reference)
CREATE TABLE compliance.regulatory_updates (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  title text NOT NULL,
  authority text NOT NULL,
  areas text[] NOT NULL DEFAULT '{}',
  status text NOT NULL CHECK (status IN ('PROPOSED','ANNOUNCED','IN_FORCE','ON_HOLD','WITHDRAWN')),
  effective_from date,
  summary text NOT NULL,
  impact text NOT NULL,
  platform_action text,
  source_url text,
  verified_at date,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE INSERT, UPDATE, DELETE ON compliance.regulatory_updates FROM fm_app;

-- ------------------------------------------------------------------ shipment paperwork profile & document register
CREATE TABLE freight.shipment_paperwork (
  shipment_id uuid PRIMARY KEY REFERENCES freight.shipments(id),
  org_id uuid NOT NULL,
  supply_type text NOT NULL DEFAULT 'SALE' CHECK (supply_type IN ('SALE','STOCK_TRANSFER','JOB_WORK','SALES_RETURN','EXHIBITION','APPROVAL')),
  dims jsonb,
  un_number text,
  multi_consignment boolean NOT NULL DEFAULT false,
  invoice_no text,
  invoice_date date,
  packing jsonb NOT NULL DEFAULT '[]'::jsonb,
  exim_job_id uuid REFERENCES exim.jobs(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_org_rls('freight.shipment_paperwork');

CREATE TABLE freight.trip_documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  shipment_id uuid NOT NULL REFERENCES freight.shipments(id),
  trip_id uuid,
  code text NOT NULL,
  number text,
  status text NOT NULL DEFAULT 'UPLOADED' CHECK (status IN ('GENERATED','UPLOADED','VERIFIED','REJECTED')),
  file_id uuid,
  valid_until timestamptz,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX trip_documents_ship_idx ON freight.trip_documents (shipment_id, code);
SELECT app.enable_org_rls('freight.trip_documents');

-- Managed-PostgreSQL owner access (see 007).
SELECT app.owner_policy(t) FROM unnest(ARRAY['toll.fastag_accounts','toll.transactions','toll.recharges','exim.jobs','exim.containers','exim.events','exim.documents','compliance.challans','freight.shipment_paperwork','freight.trip_documents']::regclass[]) AS t;
