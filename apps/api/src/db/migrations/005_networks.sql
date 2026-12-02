-- FleetMatch Ω — 005 Service networks (Divisions 6–14, 16–18), DriverCare, Risk & Assurance Centre,
-- Intelligence Network and Customer Experience.

-- ------------------------------------------------------------------ universal service catalogue
CREATE TABLE market.service_points (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL REFERENCES core.orgs(id),
  category text NOT NULL,
  name text NOT NULL,
  description text,
  lat double precision NOT NULL,
  lon double precision NOT NULL,
  place_code text,
  address text,
  corridor text,
  phone_masked text,
  open_24x7 boolean NOT NULL DEFAULT false,
  open_hours text,
  amenities text[] NOT NULL DEFAULT '{}',
  capacity integer,
  available integer,
  price_from_minor bigint,
  rating_avg numeric(3,2),
  rating_count integer NOT NULL DEFAULT 0,
  verified boolean NOT NULL DEFAULT false,
  verification_tier text NOT NULL DEFAULT 'E0',
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','PAUSED','SUSPENDED')),
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX service_points_cat_idx ON market.service_points (category, status);
CREATE INDEX service_points_geo_idx ON market.service_points (lat, lon);
CREATE TRIGGER service_points_touch BEFORE UPDATE ON market.service_points FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
ALTER TABLE market.service_points ENABLE ROW LEVEL SECURITY;
ALTER TABLE market.service_points FORCE ROW LEVEL SECURITY;
CREATE POLICY sp_read ON market.service_points FOR SELECT USING (status = 'ACTIVE' OR org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
CREATE POLICY sp_insert ON market.service_points FOR INSERT WITH CHECK (org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
CREATE POLICY sp_update ON market.service_points FOR UPDATE USING (org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
CREATE POLICY sp_delete ON market.service_points FOR DELETE USING (org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));

CREATE TABLE market.offerings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  service_point_id uuid NOT NULL REFERENCES market.service_points(id),
  name text NOT NULL,
  description text,
  unit text NOT NULL DEFAULT 'ITEM',
  price_minor bigint NOT NULL CHECK (price_minor >= 0),
  gst_rate_bps integer NOT NULL DEFAULT 500,
  available boolean NOT NULL DEFAULT true,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  sort integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX offerings_sp_idx ON market.offerings (service_point_id, sort);
ALTER TABLE market.offerings ENABLE ROW LEVEL SECURITY;
ALTER TABLE market.offerings FORCE ROW LEVEL SECURITY;
CREATE POLICY off_read ON market.offerings FOR SELECT USING (true);
CREATE POLICY off_insert ON market.offerings FOR INSERT WITH CHECK (org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
CREATE POLICY off_update ON market.offerings FOR UPDATE USING (org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
CREATE POLICY off_delete ON market.offerings FOR DELETE USING (org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));

-- Universal order/booking/dispatch record across every service category.
CREATE TABLE market.orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref text NOT NULL UNIQUE,
  category text NOT NULL,
  mode text NOT NULL CHECK (mode IN ('ORDER','BOOKING','DISPATCH')),
  service_point_id uuid NOT NULL REFERENCES market.service_points(id),
  partner_org_id uuid NOT NULL,
  buyer_org_id uuid NOT NULL,
  buyer_user_id uuid,
  driver_id uuid,
  trip_id uuid,
  vehicle_id uuid,
  status text NOT NULL,
  scheduled_for timestamptz,
  slot_end timestamptz,
  lat double precision,
  lon double precision,
  notes text,
  currency char(3) NOT NULL DEFAULT 'INR',
  subtotal_minor bigint NOT NULL DEFAULT 0,
  gst_minor bigint NOT NULL DEFAULT 0,
  total_minor bigint NOT NULL DEFAULT 0,
  commission_minor bigint NOT NULL DEFAULT 0,
  payment_method text NOT NULL DEFAULT 'FLEET_ACCOUNT' CHECK (payment_method IN ('FLEET_ACCOUNT','UPI','CASH')),
  payment_status text NOT NULL DEFAULT 'PENDING' CHECK (payment_status IN ('PENDING','AUTHORIZED','PAID','REFUNDED')),
  verify_code_hash text,
  cancel_reason text,
  rating smallint,
  attributes jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX orders_buyer_idx ON market.orders (buyer_org_id, created_at DESC);
CREATE INDEX orders_partner_idx ON market.orders (partner_org_id, status, created_at DESC);
CREATE TRIGGER orders_touch BEFORE UPDATE ON market.orders FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();
ALTER TABLE market.orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE market.orders FORCE ROW LEVEL SECURITY;
CREATE POLICY orders_parties ON market.orders FOR SELECT USING (
  buyer_org_id = (SELECT app.org_id()) OR partner_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
REVOKE INSERT, UPDATE, DELETE ON market.orders FROM fm_app;

CREATE TABLE market.order_lines (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES market.orders(id),
  offering_id uuid,
  name text NOT NULL,
  qty numeric(12,3) NOT NULL CHECK (qty > 0),
  unit text NOT NULL,
  unit_price_minor bigint NOT NULL,
  gst_rate_bps integer NOT NULL DEFAULT 0,
  amount_minor bigint NOT NULL
);
REVOKE INSERT, UPDATE, DELETE ON market.order_lines FROM fm_app;

CREATE TABLE market.order_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid NOT NULL REFERENCES market.orders(id),
  at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL,
  actor_org_id uuid,
  actor_user_id uuid,
  note text
);
CREATE INDEX order_events_order_idx ON market.order_events (order_id, at);
REVOKE INSERT, UPDATE, DELETE ON market.order_events FROM fm_app;

-- Fleet spend controls for driver purchases charged to the fleet account.
CREATE TABLE market.spend_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  category text NOT NULL,
  daily_limit_minor bigint NOT NULL,
  per_order_limit_minor bigint NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, category)
);
SELECT app.enable_org_rls('market.spend_policies');

-- Weighbridge & cargo verification (Division 16 seam 6).
CREATE TABLE market.weighments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id uuid,
  trip_id uuid,
  service_point_id uuid NOT NULL REFERENCES market.service_points(id),
  partner_org_id uuid NOT NULL,
  carrier_org_id uuid,
  vehicle_reg text NOT NULL,
  tare_kg integer,
  gross_kg integer,
  net_kg integer GENERATED ALWAYS AS (gross_kg - tare_kg) STORED,
  declared_kg integer,
  gvw_kg integer,
  slip_no text NOT NULL,
  operator_name text,
  captured_at timestamptz NOT NULL DEFAULT now(),
  evidence_hash text NOT NULL,
  grade text NOT NULL DEFAULT 'E3'
);
CREATE TRIGGER weighments_immutable BEFORE UPDATE OR DELETE ON market.weighments FOR EACH ROW EXECUTE FUNCTION app.forbid_mutation();
ALTER TABLE market.weighments ENABLE ROW LEVEL SECURITY;
ALTER TABLE market.weighments FORCE ROW LEVEL SECURITY;
CREATE POLICY weighments_parties ON market.weighments FOR SELECT USING (
  partner_org_id = (SELECT app.org_id()) OR carrier_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
REVOKE INSERT, UPDATE, DELETE ON market.weighments FROM fm_app;

-- Returnable transport items (pallets/crates) — circular loops.
CREATE TABLE market.rti_movements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  item text NOT NULL CHECK (item IN ('PALLET','CRATE','BIN','DRUM','ROLL_CAGE')),
  place_code text NOT NULL,
  counterparty text,
  trip_id uuid,
  kind text NOT NULL CHECK (kind IN ('RECEIVE','ISSUE','RETURN','LOSS','DAMAGE')),
  qty integer NOT NULL CHECK (qty > 0),
  note text,
  at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_org_rls('market.rti_movements');

-- ------------------------------------------------------------------ DriverCare (Division 12)
CREATE TABLE care.expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  driver_id uuid NOT NULL,
  trip_id uuid,
  category text NOT NULL CHECK (category IN ('FOOD','FUEL','TOLL','PARKING','REPAIR','LOADING','CHALLAN','MEDICAL','OTHER')),
  amount_minor bigint NOT NULL CHECK (amount_minor > 0),
  note text,
  receipt_file_id uuid,
  spent_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','APPROVED','REJECTED','REIMBURSED')),
  reviewed_by uuid,
  reviewed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX expenses_driver_idx ON care.expenses (driver_id, spent_at DESC);
SELECT app.enable_org_rls('care.expenses');

CREATE TABLE care.earnings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  driver_id uuid NOT NULL,
  trip_id uuid,
  kind text NOT NULL CHECK (kind IN ('TRIP_PAY','BATA','INCENTIVE','ADVANCE','DEDUCTION','REIMBURSEMENT')),
  amount_minor bigint NOT NULL,
  note text,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX earnings_driver_idx ON care.earnings (driver_id, at DESC);
SELECT app.enable_org_rls('care.earnings');

CREATE TABLE care.sos (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  driver_id uuid NOT NULL,
  trip_id uuid,
  kind text NOT NULL CHECK (kind IN ('ACCIDENT','MEDICAL','THEFT','BREAKDOWN','HARASSMENT','FIRE','OTHER')),
  lat double precision,
  lon double precision,
  note text,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','ACKNOWLEDGED','RESOLVED')),
  notified jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  acknowledged_at timestamptz,
  acknowledged_by uuid,
  resolved_at timestamptz
);
SELECT app.enable_org_rls('care.sos');

CREATE TABLE care.family_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  driver_id uuid NOT NULL,
  name text NOT NULL,
  relation text,
  phone_masked text,
  phone_vault_id uuid,
  share_live_trip boolean NOT NULL DEFAULT true,
  notify_sos boolean NOT NULL DEFAULT true,
  consent_id uuid,
  token_hash text UNIQUE,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_org_rls('care.family_links');

CREATE TABLE care.jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  title text NOT NULL,
  vehicle_class text,
  place_code text,
  salary_min_minor bigint,
  salary_max_minor bigint,
  description text,
  requirements text[] NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED')),
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE care.jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE care.jobs FORCE ROW LEVEL SECURITY;
CREATE POLICY jobs_read ON care.jobs FOR SELECT USING (status = 'OPEN' OR org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
CREATE POLICY jobs_write ON care.jobs FOR ALL USING (org_id = (SELECT app.org_id()) OR (SELECT app.is_platform())) WITH CHECK (org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));

CREATE TABLE care.job_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id uuid NOT NULL REFERENCES care.jobs(id),
  job_org_id uuid NOT NULL,
  applicant_org_id uuid NOT NULL,
  applicant_user_id uuid,
  driver_id uuid,
  message text,
  status text NOT NULL DEFAULT 'APPLIED' CHECK (status IN ('APPLIED','SHORTLISTED','HIRED','DECLINED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (job_id, driver_id)
);
ALTER TABLE care.job_applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE care.job_applications FORCE ROW LEVEL SECURITY;
CREATE POLICY job_apps_parties ON care.job_applications USING (
  job_org_id = (SELECT app.org_id()) OR applicant_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()))
  WITH CHECK (applicant_org_id = (SELECT app.org_id()) OR job_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));

-- ------------------------------------------------------------------ Risk & Assurance Centre
CREATE TABLE risk.signals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  rule text NOT NULL,
  severity text NOT NULL CHECK (severity IN ('LOW','MEDIUM','HIGH','CRITICAL')),
  score integer NOT NULL CHECK (score BETWEEN 0 AND 100),
  subject_type text NOT NULL,
  subject_id text NOT NULL,
  org_id uuid,
  trip_id uuid,
  shipment_id uuid,
  title text NOT NULL,
  explanation text NOT NULL,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CONFIRMED','DISMISSED')),
  case_id uuid,
  dedupe_key text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by uuid,
  reviewed_at timestamptz,
  review_note text
);
CREATE INDEX signals_open_idx ON risk.signals (status, severity, created_at DESC);
REVOKE ALL ON risk.signals FROM fm_app;

CREATE TABLE risk.cases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref text NOT NULL UNIQUE,
  title text NOT NULL,
  kind text NOT NULL,
  severity text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','INVESTIGATING','RESOLVED','CLOSED')),
  org_id uuid,
  assignee_user_id uuid,
  summary text,
  resolution text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
REVOKE ALL ON risk.cases FROM fm_app;

CREATE TABLE risk.disputes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref text NOT NULL UNIQUE,
  trip_id uuid NOT NULL,
  shipment_id uuid,
  raised_by_org_id uuid NOT NULL,
  against_org_id uuid NOT NULL,
  raised_by_user_id uuid,
  type text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','UNDER_REVIEW','AWAITING_INFO','RESOLVED','REJECTED','WITHDRAWN')),
  claimed_minor bigint NOT NULL DEFAULT 0,
  held_minor bigint NOT NULL DEFAULT 0,
  resolution text,
  resolved_minor bigint,
  description text NOT NULL,
  sla_due_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz,
  resolved_by uuid
);
CREATE INDEX disputes_trip_idx ON risk.disputes (trip_id);
ALTER TABLE risk.disputes ENABLE ROW LEVEL SECURITY;
ALTER TABLE risk.disputes FORCE ROW LEVEL SECURITY;
CREATE POLICY disputes_parties ON risk.disputes FOR SELECT USING (
  raised_by_org_id = (SELECT app.org_id()) OR against_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));
REVOKE INSERT, UPDATE, DELETE ON risk.disputes FROM fm_app;

CREATE TABLE risk.dispute_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dispute_id uuid NOT NULL REFERENCES risk.disputes(id),
  raised_by_org_id uuid NOT NULL,
  against_org_id uuid NOT NULL,
  author_org_id uuid NOT NULL,
  author_user_id uuid,
  body text NOT NULL,
  file_ids uuid[] NOT NULL DEFAULT '{}',
  internal boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE risk.dispute_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE risk.dispute_messages FORCE ROW LEVEL SECURITY;
CREATE POLICY dispute_messages_parties ON risk.dispute_messages FOR SELECT USING (
  (SELECT app.is_platform()) OR (NOT internal AND (raised_by_org_id = (SELECT app.org_id()) OR against_org_id = (SELECT app.org_id()))));
REVOKE INSERT, UPDATE, DELETE ON risk.dispute_messages FROM fm_app;

CREATE TABLE risk.insurance_policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  shipment_id uuid NOT NULL,
  insurer_org_id uuid,
  policy_no text NOT NULL UNIQUE,
  coverage text NOT NULL DEFAULT 'ALL_RISK',
  sum_insured_minor bigint NOT NULL,
  premium_minor bigint NOT NULL,
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','EXPIRED','CLAIMED','CANCELLED')),
  valid_from timestamptz NOT NULL,
  valid_to timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_org_rls('risk.insurance_policies');

CREATE TABLE risk.claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref text NOT NULL UNIQUE,
  org_id uuid NOT NULL,
  trip_id uuid NOT NULL,
  shipment_id uuid,
  policy_id uuid REFERENCES risk.insurance_policies(id),
  type text NOT NULL CHECK (type IN ('DAMAGE','SHORTAGE','THEFT','LOSS','DELAY')),
  status text NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','SURVEY','APPROVED','REJECTED','SETTLED')),
  claimed_minor bigint NOT NULL CHECK (claimed_minor > 0),
  approved_minor bigint,
  description text NOT NULL,
  evidence jsonb NOT NULL DEFAULT '{}'::jsonb,
  insurer_ref text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_org_rls('risk.claims');

CREATE TABLE risk.qa_audits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  service_point_id uuid,
  auditor_user_id uuid,
  checklist jsonb NOT NULL,
  score integer NOT NULL CHECK (score BETWEEN 0 AND 100),
  result text NOT NULL CHECK (result IN ('PASS','CONDITIONAL','FAIL')),
  findings text,
  created_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_org_rls('risk.qa_audits');

CREATE TABLE risk.capa_actions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  audit_id uuid REFERENCES risk.qa_audits(id),
  action text NOT NULL,
  due_at date NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','DONE','OVERDUE')),
  closed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_org_rls('risk.capa_actions');

-- ------------------------------------------------------------------ Intelligence Network (Division 20)
CREATE TABLE intel.rate_index (
  lane_key text NOT NULL,
  vehicle_class text NOT NULL,
  as_of date NOT NULL,
  samples integer NOT NULL,
  p25_per_km_minor integer NOT NULL,
  median_per_km_minor integer NOT NULL,
  p75_per_km_minor integer NOT NULL,
  ewma_per_km_minor integer NOT NULL,
  demand_supply_ratio numeric(6,3) NOT NULL DEFAULT 1,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (lane_key, vehicle_class, as_of)
);
REVOKE INSERT, UPDATE, DELETE ON intel.rate_index FROM fm_app;

CREATE TABLE intel.forecasts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('DEMAND','SUPPLY')),
  key text NOT NULL,
  day date NOT NULL,
  value numeric(12,2) NOT NULL,
  lower numeric(12,2) NOT NULL,
  upper numeric(12,2) NOT NULL,
  model text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, key, day)
);
REVOKE INSERT, UPDATE, DELETE ON intel.forecasts FROM fm_app;

CREATE TABLE intel.simulations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  params jsonb NOT NULL,
  seed integer NOT NULL,
  model_version text NOT NULL,
  snapshot jsonb NOT NULL DEFAULT '{}'::jsonb,
  result jsonb,
  status text NOT NULL DEFAULT 'DONE',
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON intel.simulations FROM fm_app;

-- ------------------------------------------------------------------ Customer Experience
CREATE TABLE support.tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref text NOT NULL UNIQUE,
  org_id uuid NOT NULL,
  user_id uuid,
  category text NOT NULL CHECK (category IN ('TRIP','PAYMENT','ACCOUNT','MARKETPLACE','TECHNICAL','SAFETY','COMPLIANCE','OTHER')),
  priority text NOT NULL DEFAULT 'NORMAL' CHECK (priority IN ('LOW','NORMAL','HIGH','URGENT')),
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','PENDING_CUSTOMER','PENDING_INTERNAL','RESOLVED','CLOSED')),
  subject text NOT NULL,
  trip_id uuid,
  order_id uuid,
  language text NOT NULL DEFAULT 'en',
  channel text NOT NULL DEFAULT 'APP',
  sla_due_at timestamptz NOT NULL,
  assignee_user_id uuid,
  csat smallint CHECK (csat BETWEEN 1 AND 5),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);
CREATE INDEX tickets_status_idx ON support.tickets (status, priority, sla_due_at);
SELECT app.enable_org_rls('support.tickets');

CREATE TABLE support.messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id uuid NOT NULL REFERENCES support.tickets(id),
  org_id uuid NOT NULL,
  author_user_id uuid,
  author_side text NOT NULL CHECK (author_side IN ('CUSTOMER','AGENT','SYSTEM')),
  body text NOT NULL,
  internal boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE support.messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE support.messages FORCE ROW LEVEL SECURITY;
CREATE POLICY messages_org ON support.messages USING (
  (SELECT app.is_platform()) OR (org_id = (SELECT app.org_id()) AND NOT internal))
  WITH CHECK ((SELECT app.is_platform()) OR (org_id = (SELECT app.org_id()) AND NOT internal));
