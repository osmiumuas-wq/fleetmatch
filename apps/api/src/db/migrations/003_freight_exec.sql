-- FleetMatch Ω — 003 Freight Network (Div 1), Control Tower execution graph (Div 4), Trade & Compliance (Div 17)

-- ------------------------------------------------------------------ freight: locations, contracts
CREATE TABLE freight.addresses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  label text NOT NULL,
  line1 text,
  city text NOT NULL,
  state text,
  pincode text,
  place_code text,
  lat double precision NOT NULL,
  lon double precision NOT NULL,
  contact_name text,
  contact_phone_masked text,
  gstin text,
  dock_hours text,
  created_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_org_rls('freight.addresses');

-- Contract Intelligence: versioned agreements with lane rate cards, SLA terms and preferred carriers.
CREATE TABLE freight.contracts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  name text NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('DRAFT','ACTIVE','EXPIRED','TERMINATED')),
  version integer NOT NULL DEFAULT 1,
  parent_id uuid REFERENCES freight.contracts(id),
  valid_from date NOT NULL,
  valid_to date NOT NULL,
  payment_terms_days integer NOT NULL DEFAULT 15,
  sla jsonb NOT NULL DEFAULT '{}'::jsonb,
  preferred_carriers uuid[] NOT NULL DEFAULT '{}',
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (valid_to >= valid_from)
);
SELECT app.enable_org_rls('freight.contracts');

CREATE TABLE freight.contract_lanes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  contract_id uuid NOT NULL REFERENCES freight.contracts(id),
  origin_code text NOT NULL,
  dest_code text NOT NULL,
  vehicle_class text NOT NULL,
  rate_minor bigint NOT NULL CHECK (rate_minor > 0),
  currency char(3) NOT NULL DEFAULT 'INR',
  UNIQUE (contract_id, origin_code, dest_code, vehicle_class)
);
SELECT app.enable_org_rls('freight.contract_lanes');

-- ------------------------------------------------------------------ shipments & quotes
CREATE TABLE freight.shipments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref text NOT NULL UNIQUE,
  org_id uuid NOT NULL,
  created_by uuid,
  status text NOT NULL DEFAULT 'DRAFT',
  kind text NOT NULL DEFAULT 'FTL' CHECK (kind IN ('FTL','RETURN','RESCUE')),
  parent_shipment_id uuid REFERENCES freight.shipments(id),
  group_ref text,
  origin jsonb NOT NULL,
  destination jsonb NOT NULL,
  origin_code text,
  dest_code text,
  origin_region text,
  dest_region text,
  origin_lat double precision NOT NULL,
  origin_lon double precision NOT NULL,
  dest_lat double precision NOT NULL,
  dest_lon double precision NOT NULL,
  pickup_from timestamptz NOT NULL,
  pickup_to timestamptz NOT NULL,
  deliver_by timestamptz,
  vehicle_class text NOT NULL,
  body_type text NOT NULL DEFAULT 'CLOSED',
  weight_kg integer NOT NULL CHECK (weight_kg > 0),
  volume_cbm numeric(10,2),
  packages integer,
  cargo_type text NOT NULL DEFAULT 'GENERAL',
  commodity text,
  hsn_code text,
  cargo_value_minor bigint NOT NULL DEFAULT 0,
  hazmat_class text,
  temp_min_c numeric(5,1),
  temp_max_c numeric(5,1),
  special_instructions text,
  distance_km integer NOT NULL,
  transit_min integer NOT NULL,
  settlement_track text NOT NULL DEFAULT 'PA_ESCROW' CHECK (settlement_track IN ('PA_ESCROW','OFF_ESCROW_UTR')),
  contract_id uuid,
  consignee jsonb NOT NULL DEFAULT '{}'::jsonb,
  ewb_required boolean NOT NULL DEFAULT false,
  insurance_opted boolean NOT NULL DEFAULT false,
  currency char(3) NOT NULL DEFAULT 'INR',
  price_minor bigint,
  tax_minor bigint,
  total_minor bigint,
  quote_id uuid,
  carbon jsonb,
  cancelled_at timestamptz,
  cancel_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (pickup_to >= pickup_from)
);
CREATE INDEX shipments_org_idx ON freight.shipments (org_id, created_at DESC);
CREATE INDEX shipments_lane_idx ON freight.shipments (origin_code, dest_code, created_at DESC);
CREATE TRIGGER shipments_touch BEFORE UPDATE ON freight.shipments FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
SELECT app.enable_org_rls('freight.shipments');

CREATE TABLE freight.quotes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  shipment_id uuid,
  origin_code text,
  dest_code text,
  vehicle_class text NOT NULL,
  distance_km integer NOT NULL,
  currency char(3) NOT NULL DEFAULT 'INR',
  price_minor bigint NOT NULL CHECK (price_minor > 0),
  gst_regime text NOT NULL,
  gst_minor bigint NOT NULL,
  total_minor bigint NOT NULL,
  breakdown jsonb NOT NULL DEFAULT '{}'::jsonb,
  benchmark jsonb NOT NULL DEFAULT '{}'::jsonb,
  carbon jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'ISSUED' CHECK (status IN ('ISSUED','ACCEPTED','EXPIRED')),
  valid_until timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_org_rls('freight.quotes');

-- P7/P12: carrier payout, platform fee and COGS behind each quote are internal-only.
CREATE TABLE freight.quote_internals (
  quote_id uuid PRIMARY KEY REFERENCES freight.quotes(id),
  carrier_payout_minor bigint NOT NULL,
  ceiling_payout_minor bigint NOT NULL,
  platform_fee_minor bigint NOT NULL,
  cogs_minor bigint NOT NULL,
  rate_source text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (platform_fee_minor > cogs_minor AND cogs_minor * 100 <= (platform_fee_minor - cogs_minor) * 15)
);
REVOKE ALL ON freight.quote_internals FROM fm_app;

-- ------------------------------------------------------------------ tenders, offers, bids, locks
CREATE TABLE freight.tenders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref text NOT NULL UNIQUE,
  shipment_id uuid NOT NULL REFERENCES freight.shipments(id),
  shipper_org_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','AWARDED','EXPIRED','CANCELLED')),
  mode text NOT NULL DEFAULT 'FIXED' CHECK (mode IN ('FIXED','BID')),
  phase text NOT NULL DEFAULT 'SPOT' CHECK (phase IN ('CONTRACT','SPOT')),
  version integer NOT NULL DEFAULT 1,
  load jsonb NOT NULL,
  origin_code text,
  dest_code text,
  origin_region text,
  dest_region text,
  origin_lat double precision NOT NULL,
  origin_lon double precision NOT NULL,
  dest_lat double precision NOT NULL,
  dest_lon double precision NOT NULL,
  pickup_from timestamptz NOT NULL,
  pickup_to timestamptz NOT NULL,
  vehicle_class text NOT NULL,
  settlement_track text NOT NULL,
  phase_ends_at timestamptz,
  expires_at timestamptz NOT NULL,
  awarded_carrier_org_id uuid,
  awarded_at timestamptz,
  trip_id uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tenders_open_idx ON freight.tenders (status, pickup_from) WHERE status = 'OPEN';
CREATE TRIGGER tenders_touch BEFORE UPDATE ON freight.tenders FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

CREATE TABLE freight.tender_invites (
  tender_id uuid NOT NULL REFERENCES freight.tenders(id),
  shipper_org_id uuid NOT NULL,
  carrier_org_id uuid NOT NULL,
  rank integer NOT NULL DEFAULT 1,
  window_ends_at timestamptz,
  declined_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tender_id, carrier_org_id)
);
ALTER TABLE freight.tender_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE freight.tender_invites FORCE ROW LEVEL SECURITY;
-- Self-contained policy (no reference back to tenders) so tender/invite policies cannot recurse.
CREATE POLICY invites_read ON freight.tender_invites FOR SELECT USING (
  carrier_org_id = (SELECT app.org_id()) OR shipper_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
CREATE POLICY invites_decline ON freight.tender_invites FOR UPDATE USING (carrier_org_id = (SELECT app.org_id()));
REVOKE INSERT, DELETE ON freight.tender_invites FROM fm_app;

ALTER TABLE freight.tenders ENABLE ROW LEVEL SECURITY;
ALTER TABLE freight.tenders FORCE ROW LEVEL SECURITY;
-- Shipper sees its own tenders; carriers see open spot tenders, tenders they are invited to, and tenders they won.
CREATE POLICY tenders_read ON freight.tenders FOR SELECT USING (
  shipper_org_id = (SELECT app.org_id())
  OR (SELECT app.is_platform())
  OR awarded_carrier_org_id = (SELECT app.org_id())
  OR ((SELECT app.org_type()) IN ('CARRIER','BROKER') AND status = 'OPEN' AND (
        phase = 'SPOT' OR EXISTS (SELECT 1 FROM freight.tender_invites i WHERE i.tender_id = tenders.id AND i.carrier_org_id = (SELECT app.org_id())))));
REVOKE INSERT, UPDATE, DELETE ON freight.tenders FROM fm_app;

-- Carrier-facing payout offer, kept off the shipper-visible tender row (P7).
CREATE TABLE freight.tender_offers (
  tender_id uuid PRIMARY KEY REFERENCES freight.tenders(id),
  shipper_org_id uuid NOT NULL,
  offer_payout_minor bigint NOT NULL CHECK (offer_payout_minor > 0),
  currency char(3) NOT NULL DEFAULT 'INR',
  escalations integer NOT NULL DEFAULT 0,
  next_escalation_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE freight.tender_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE freight.tender_offers FORCE ROW LEVEL SECURITY;
CREATE POLICY offers_read ON freight.tender_offers FOR SELECT USING (
  (SELECT app.is_platform()) OR ((SELECT app.org_type()) IN ('CARRIER','BROKER') AND shipper_org_id <> (SELECT app.org_id())));
REVOKE INSERT, UPDATE, DELETE ON freight.tender_offers FROM fm_app;

CREATE TABLE freight.tender_ceilings (
  tender_id uuid PRIMARY KEY REFERENCES freight.tenders(id),
  ceiling_payout_minor bigint NOT NULL,
  shipper_price_minor bigint NOT NULL
);
REVOKE ALL ON freight.tender_ceilings FROM fm_app;

CREATE TABLE freight.bids (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tender_id uuid NOT NULL REFERENCES freight.tenders(id),
  carrier_org_id uuid NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  vehicle_id uuid,
  driver_id uuid,
  eta_pickup_at timestamptz,
  note text,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','WITHDRAWN','ACCEPTED','REJECTED','EXPIRED')),
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX bids_active_uq ON freight.bids (tender_id, carrier_org_id) WHERE status = 'ACTIVE';
SELECT app.enable_org_rls('freight.bids', 'carrier_org_id');

CREATE TABLE freight.quote_locks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tender_id uuid NOT NULL REFERENCES freight.tenders(id),
  carrier_org_id uuid NOT NULL,
  locked_payout_minor bigint NOT NULL,
  tender_version integer NOT NULL,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX quote_locks_tender_idx ON freight.quote_locks (tender_id, carrier_org_id, created_at DESC);
SELECT app.enable_org_rls('freight.quote_locks', 'carrier_org_id');

-- ------------------------------------------------------------------ bilateral commercial envelopes (P7)
CREATE TABLE freight.envelopes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id uuid NOT NULL,
  shipment_id uuid NOT NULL,
  leg text NOT NULL CHECK (leg IN ('SHIPPER_PLATFORM','PLATFORM_CARRIER')),
  payer_org_id uuid NOT NULL,
  payee_org_id uuid NOT NULL,
  currency char(3) NOT NULL DEFAULT 'INR',
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  gst_regime text NOT NULL,
  gst_minor bigint NOT NULL DEFAULT 0,
  tds_section text,
  tds_minor bigint NOT NULL DEFAULT 0,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','CLOSED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (trip_id, leg)
);
ALTER TABLE freight.envelopes ENABLE ROW LEVEL SECURITY;
ALTER TABLE freight.envelopes FORCE ROW LEVEL SECURITY;
CREATE POLICY envelopes_parties ON freight.envelopes FOR SELECT USING (
  payer_org_id = (SELECT app.org_id()) OR payee_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
REVOKE INSERT, UPDATE, DELETE ON freight.envelopes FROM fm_app;

-- Post-award changes are differential amendments, never silent edits (P6).
CREATE TABLE freight.envelope_amendments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  envelope_id uuid NOT NULL REFERENCES freight.envelopes(id),
  trip_id uuid NOT NULL,
  payer_org_id uuid NOT NULL,
  payee_org_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('DETENTION','LOADING','UNLOADING','TOLL_DIFF','EXTRA_KM','DAMAGE_DEDUCTION','SHORTAGE_DEDUCTION','LATE_PENALTY','DISPUTE_SETTLEMENT','OTHER')),
  amount_minor bigint NOT NULL,
  reason text NOT NULL,
  status text NOT NULL DEFAULT 'PROPOSED' CHECK (status IN ('PROPOSED','APPROVED','REJECTED')),
  proposed_by_org_id uuid NOT NULL,
  decided_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  decided_at timestamptz
);
ALTER TABLE freight.envelope_amendments ENABLE ROW LEVEL SECURITY;
ALTER TABLE freight.envelope_amendments FORCE ROW LEVEL SECURITY;
CREATE POLICY amendments_parties ON freight.envelope_amendments FOR SELECT USING (
  payer_org_id = (SELECT app.org_id()) OR payee_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
REVOKE INSERT, UPDATE, DELETE ON freight.envelope_amendments FROM fm_app;

CREATE TABLE freight.trip_margins (
  trip_id uuid PRIMARY KEY,
  shipper_price_minor bigint NOT NULL,
  carrier_payout_minor bigint NOT NULL,
  platform_fee_minor bigint NOT NULL,
  cogs_minor bigint NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON freight.trip_margins FROM fm_app;

-- ------------------------------------------------------------------ execution graph (zero prices, P7)
CREATE TABLE exec.trips (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref text NOT NULL UNIQUE,
  shipment_id uuid NOT NULL,
  tender_id uuid NOT NULL,
  shipper_org_id uuid NOT NULL,
  carrier_org_id uuid NOT NULL,
  vehicle_id uuid NOT NULL,
  driver_id uuid NOT NULL,
  state text NOT NULL DEFAULT 'AWARDED_PENDING_COMPLIANCE',
  execution_mode text NOT NULL DEFAULT 'A' CHECK (execution_mode IN ('A','B')),
  fencing_token integer NOT NULL DEFAULT 1,
  device_session_seq integer NOT NULL DEFAULT 1,
  load jsonb NOT NULL,
  origin_lat double precision NOT NULL,
  origin_lon double precision NOT NULL,
  dest_lat double precision NOT NULL,
  dest_lon double precision NOT NULL,
  distance_km integer NOT NULL,
  planned_pickup_at timestamptz NOT NULL,
  planned_delivery_at timestamptz NOT NULL,
  eta_at timestamptz,
  started_at timestamptz,
  arrived_pickup_at timestamptz,
  departed_at timestamptz,
  arrived_delivery_at timestamptz,
  delivered_at timestamptz,
  pod_grade text,
  pod_method text,
  delivery_outcome jsonb,
  clearance_status text NOT NULL DEFAULT 'PENDING',
  ewb_status text NOT NULL DEFAULT 'NOT_REQUIRED',
  last_lat double precision,
  last_lon double precision,
  last_ping_at timestamptz,
  progress_pct numeric(5,2) NOT NULL DEFAULT 0,
  risk_level text NOT NULL DEFAULT 'LOW' CHECK (risk_level IN ('LOW','MEDIUM','HIGH')),
  open_exceptions integer NOT NULL DEFAULT 0,
  sla jsonb NOT NULL DEFAULT '{}'::jsonb,
  carbon jsonb,
  parent_trip_id uuid,
  settled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX trips_state_idx ON exec.trips (state);
CREATE INDEX trips_carrier_idx ON exec.trips (carrier_org_id, created_at DESC);
CREATE INDEX trips_shipper_idx ON exec.trips (shipper_org_id, created_at DESC);
CREATE INDEX trips_driver_idx ON exec.trips (driver_id, state);
CREATE TRIGGER trips_touch BEFORE UPDATE ON exec.trips FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

CREATE TABLE exec.trip_participants (
  trip_id uuid NOT NULL REFERENCES exec.trips(id),
  org_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('SHIPPER','CARRIER','BROKER','PLATFORM')),
  PRIMARY KEY (trip_id, org_id)
);
CREATE INDEX trip_participants_org_idx ON exec.trip_participants (org_id);
SELECT app.enable_org_rls('exec.trip_participants');
REVOKE INSERT, UPDATE, DELETE ON exec.trip_participants FROM fm_app;

ALTER TABLE exec.trips ENABLE ROW LEVEL SECURITY;
ALTER TABLE exec.trips FORCE ROW LEVEL SECURITY;
CREATE POLICY trips_participants ON exec.trips FOR SELECT USING (
  (SELECT app.is_platform()) OR EXISTS (SELECT 1 FROM exec.trip_participants p WHERE p.trip_id = trips.id AND p.org_id = (SELECT app.org_id())));
REVOKE INSERT, UPDATE, DELETE ON exec.trips FROM fm_app;

-- P2: a vehicle or driver can never hold two overlapping live leases.
CREATE TABLE exec.capacity_leases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id uuid NOT NULL REFERENCES exec.trips(id),
  carrier_org_id uuid NOT NULL,
  resource_type text NOT NULL CHECK (resource_type IN ('VEHICLE','DRIVER')),
  resource_id uuid NOT NULL,
  during tstzrange NOT NULL,
  status text NOT NULL DEFAULT 'HOLD' CHECK (status IN ('HOLD','COMMITTED','RELEASED','EXPIRED')),
  fencing_token integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  released_at timestamptz,
  CONSTRAINT lease_no_overlap EXCLUDE USING gist (resource_type WITH =, resource_id WITH =, during WITH &&) WHERE (status IN ('HOLD','COMMITTED'))
);
CREATE INDEX leases_trip_idx ON exec.capacity_leases (trip_id);
SELECT app.enable_org_rls('exec.capacity_leases', 'carrier_org_id');
REVOKE INSERT, UPDATE, DELETE ON exec.capacity_leases FROM fm_app;

-- Shared timeline; append-only so incidents can never be hidden (P6).
CREATE TABLE exec.trip_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq bigserial,
  trip_id uuid NOT NULL REFERENCES exec.trips(id),
  at timestamptz NOT NULL DEFAULT now(),
  kind text NOT NULL,
  from_state text,
  to_state text,
  actor_type text NOT NULL DEFAULT 'SYSTEM',
  actor_user_id uuid,
  actor_org_id uuid,
  title text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  lat double precision,
  lon double precision
);
CREATE INDEX trip_events_trip_idx ON exec.trip_events (trip_id, seq);
CREATE TRIGGER trip_events_immutable BEFORE UPDATE OR DELETE ON exec.trip_events FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();
ALTER TABLE exec.trip_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE exec.trip_events FORCE ROW LEVEL SECURITY;
CREATE POLICY trip_events_participants ON exec.trip_events FOR SELECT USING (
  (SELECT app.is_platform()) OR EXISTS (SELECT 1 FROM exec.trip_participants p WHERE p.trip_id = exec.trip_events.trip_id AND p.org_id = (SELECT app.org_id())));
REVOKE INSERT, UPDATE, DELETE ON exec.trip_events FROM fm_app;

-- Evidence chain (P5): every signed device submission is stored, including quarantined ones (E1 tombstones).
CREATE TABLE exec.evidence (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id uuid NOT NULL REFERENCES exec.trips(id),
  device_session_seq integer NOT NULL,
  seq integer NOT NULL,
  fencing_token integer NOT NULL,
  event_type text NOT NULL,
  payload_schema_version integer NOT NULL DEFAULT 1,
  payload_canonical text NOT NULL,
  created_utc text NOT NULL,
  media_sha256 text,
  media_file_id uuid,
  prev_hash text NOT NULL,
  entry_hash text NOT NULL,
  signature text,
  alg text,
  device_id uuid,
  received_at timestamptz NOT NULL DEFAULT now(),
  ack_state text NOT NULL CHECK (ack_state IN ('ACCEPTED','QUARANTINED_E1','REJECTED_SUPERSEDED')),
  grade text NOT NULL,
  quarantine_reason text,
  source text NOT NULL DEFAULT 'DRIVER_APP',
  lat double precision,
  lon double precision,
  UNIQUE (trip_id, device_session_seq, seq)
);
CREATE INDEX evidence_quarantine_idx ON exec.evidence (received_at) WHERE ack_state = 'QUARANTINED_E1';
CREATE TRIGGER evidence_immutable BEFORE UPDATE OR DELETE ON exec.evidence FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();
ALTER TABLE exec.evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE exec.evidence FORCE ROW LEVEL SECURITY;
CREATE POLICY evidence_participants ON exec.evidence FOR SELECT USING (
  (SELECT app.is_platform()) OR EXISTS (SELECT 1 FROM exec.trip_participants p WHERE p.trip_id = exec.evidence.trip_id AND p.org_id = (SELECT app.org_id())));
REVOKE INSERT, UPDATE, DELETE ON exec.evidence FROM fm_app;

CREATE TABLE exec.evidence_resolutions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  evidence_id uuid NOT NULL UNIQUE REFERENCES exec.evidence(id),
  trip_id uuid NOT NULL,
  resolution text NOT NULL CHECK (resolution IN ('ACCEPTED_AFTER_REVIEW','RECAPTURED','REJECTED')),
  note text,
  resolved_by uuid,
  resolved_at timestamptz NOT NULL DEFAULT now()
);
REVOKE INSERT, UPDATE, DELETE ON exec.evidence_resolutions FROM fm_app;

CREATE TABLE exec.telemetry (
  id bigserial PRIMARY KEY,
  trip_id uuid,
  vehicle_id uuid NOT NULL,
  recorded_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  lat double precision NOT NULL CHECK (lat BETWEEN -90 AND 90),
  lon double precision NOT NULL CHECK (lon BETWEEN -180 AND 180),
  speed_kmh numeric(6,1),
  heading numeric(5,1),
  accuracy_m numeric(7,1),
  source text NOT NULL DEFAULT 'APP'
);
CREATE INDEX telemetry_trip_idx ON exec.telemetry (trip_id, recorded_at);
CREATE INDEX telemetry_time_brin ON exec.telemetry USING brin (recorded_at);
REVOKE ALL ON exec.telemetry FROM fm_app;

CREATE TABLE exec.telemetry_quarantine (
  id bigserial PRIMARY KEY,
  trip_id uuid,
  vehicle_id uuid,
  recorded_at timestamptz,
  received_at timestamptz NOT NULL DEFAULT now(),
  lat double precision,
  lon double precision,
  speed_kmh numeric(6,1),
  reason text NOT NULL,
  raw jsonb
);
REVOKE ALL ON exec.telemetry_quarantine FROM fm_app;

CREATE TABLE exec.vehicle_positions (
  vehicle_id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  trip_id uuid,
  lat double precision NOT NULL,
  lon double precision NOT NULL,
  speed_kmh numeric(6,1),
  heading numeric(5,1),
  recorded_at timestamptz NOT NULL,
  stationary_since timestamptz
);
SELECT app.enable_org_rls('exec.vehicle_positions');

CREATE TABLE exec.exceptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id uuid NOT NULL REFERENCES exec.trips(id),
  kind text NOT NULL,
  severity text NOT NULL DEFAULT 'MEDIUM' CHECK (severity IN ('LOW','MEDIUM','HIGH','CRITICAL')),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','ACKNOWLEDGED','RESOLVED')),
  reason text,
  penalty_exempt boolean NOT NULL DEFAULT false,
  title text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  lat double precision,
  lon double precision,
  opened_at timestamptz NOT NULL DEFAULT now(),
  acknowledged_at timestamptz,
  acknowledged_by uuid,
  resolved_at timestamptz,
  resolved_by uuid,
  resolution text
);
CREATE INDEX exceptions_open_idx ON exec.exceptions (status, severity, opened_at) WHERE status <> 'RESOLVED';
CREATE INDEX exceptions_trip_idx ON exec.exceptions (trip_id);
ALTER TABLE exec.exceptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE exec.exceptions FORCE ROW LEVEL SECURITY;
CREATE POLICY exceptions_participants ON exec.exceptions FOR SELECT USING (
  (SELECT app.is_platform()) OR EXISTS (SELECT 1 FROM exec.trip_participants p WHERE p.trip_id = exec.exceptions.trip_id AND p.org_id = (SELECT app.org_id())));
REVOKE INSERT, UPDATE, DELETE ON exec.exceptions FROM fm_app;

-- Zero-login consignee and family links: only token hashes are stored.
CREATE TABLE exec.share_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id uuid NOT NULL REFERENCES exec.trips(id),
  kind text NOT NULL CHECK (kind IN ('TRACK','POD','FAMILY')),
  token_hash text NOT NULL UNIQUE,
  pin_hash text,
  pin_attempts integer NOT NULL DEFAULT 0,
  locked_at timestamptz,
  session_hash text,
  session_expires_at timestamptz,
  consumed_at timestamptz,
  label text,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz
);
CREATE INDEX share_tokens_trip_idx ON exec.share_tokens (trip_id, kind);
REVOKE ALL ON exec.share_tokens FROM fm_app;

CREATE TABLE exec.handoffs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id uuid NOT NULL REFERENCES exec.trips(id),
  from_driver_id uuid,
  to_driver_id uuid NOT NULL,
  from_vehicle_id uuid,
  to_vehicle_id uuid,
  reason text NOT NULL,
  fencing_token_before integer NOT NULL,
  fencing_token_after integer NOT NULL,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE INSERT, UPDATE, DELETE ON exec.handoffs FROM fm_app;

-- Driver community route intelligence (crowd-sourced, expiring).
CREATE TABLE exec.road_reports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  reporter_user_id uuid,
  kind text NOT NULL CHECK (kind IN ('POLICE_CHECK','ROAD_CLOSURE','FLOOD','ACCIDENT','TRAFFIC','NO_ENTRY','UNSAFE_AREA','FUEL_SHORTAGE','GOOD_PARKING','OTHER')),
  lat double precision NOT NULL,
  lon double precision NOT NULL,
  note text,
  upvotes integer NOT NULL DEFAULT 0,
  downvotes integer NOT NULL DEFAULT 0,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX road_reports_active_idx ON exec.road_reports (expires_at);

-- ------------------------------------------------------------------ compliance
CREATE TABLE compliance.tax_rule_snapshots (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  effective_from date NOT NULL,
  effective_to date,
  rules jsonb NOT NULL,
  config_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TRIGGER tax_snapshot_immutable BEFORE UPDATE OR DELETE ON compliance.tax_rule_snapshots FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();
REVOKE INSERT, UPDATE, DELETE ON compliance.tax_rule_snapshots FROM fm_app;

CREATE TABLE compliance.tds_accumulators (
  payer_org_id uuid NOT NULL,
  payee_org_id uuid NOT NULL,
  fy text NOT NULL,
  total_minor bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (payer_org_id, payee_org_id, fy)
);
REVOKE ALL ON compliance.tds_accumulators FROM fm_app;

CREATE TABLE compliance.clearances (
  trip_id uuid PRIMARY KEY REFERENCES exec.trips(id),
  status text NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','CLEARED_E3','PROVISIONAL_E2','E2_OVERDUE_HOLD','BLOCKED')),
  checks jsonb NOT NULL DEFAULT '[]'::jsonb,
  reasons text[] NOT NULL DEFAULT '{}',
  provisional_by uuid,
  provisional_at timestamptz,
  provisional_expires_at timestamptz,
  provisional_file_id uuid,
  provisional_note text,
  cleared_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE INSERT, UPDATE, DELETE ON compliance.clearances FROM fm_app;

CREATE TABLE compliance.eway_bills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id uuid NOT NULL UNIQUE REFERENCES exec.trips(id),
  shipment_id uuid NOT NULL,
  ewb_number text,
  status text NOT NULL CHECK (status IN ('PART_A_STAGED','ACTIVE','FAILED','CANCELLED','EXPIRED')),
  part_a jsonb NOT NULL DEFAULT '{}'::jsonb,
  vehicle_no text,
  valid_until timestamptz,
  last_error_code text,
  gsp_tx_id text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
REVOKE INSERT, UPDATE, DELETE ON compliance.eway_bills FROM fm_app;

CREATE TABLE compliance.check_log (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id uuid,
  subject_type text NOT NULL,
  subject_id uuid,
  check_name text NOT NULL,
  provider text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('OK','FAIL','UNAVAILABLE')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  latency_ms integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX check_log_trip_idx ON compliance.check_log (trip_id, created_at);
REVOKE ALL ON compliance.check_log FROM fm_app;
