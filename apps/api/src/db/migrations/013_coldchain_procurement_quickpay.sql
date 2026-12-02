-- FleetMatch Ω — 013 cold-chain temperature monitoring, shipper RFQ lane bidding and carrier QuickPay.

-- ------------------------------------------------------------------ cold chain
-- Reefer readings from a sensor (device webhook), the simulator, or the driver reading the reefer display.
-- org_id is the carrier; shippers read them through the trip in system transactions.
CREATE TABLE exec.temperature_readings (
  id bigserial PRIMARY KEY,
  org_id uuid NOT NULL,
  trip_id uuid NOT NULL REFERENCES exec.trips(id),
  vehicle_id uuid,
  recorded_at timestamptz NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  temp_c numeric(5,1) NOT NULL CHECK (temp_c BETWEEN -40 AND 70),
  setpoint_c numeric(5,1) CHECK (setpoint_c IS NULL OR setpoint_c BETWEEN -40 AND 40),
  door_open boolean NOT NULL DEFAULT false,
  source text NOT NULL DEFAULT 'SENSOR' CHECK (source IN ('SENSOR','DRIVER','SIM')),
  UNIQUE (trip_id, recorded_at, source)
);
CREATE INDEX temperature_readings_trip_idx ON exec.temperature_readings (trip_id, recorded_at);
SELECT app.enable_org_rls('exec.temperature_readings');

-- ------------------------------------------------------------------ RFQ (lane procurement)
CREATE TABLE freight.rfqs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ref text NOT NULL UNIQUE,
  org_id uuid NOT NULL,
  title text NOT NULL,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','CLOSED','AWARDED','CANCELLED')),
  closes_at timestamptz NOT NULL,
  valid_from date NOT NULL,
  valid_to date NOT NULL,
  payment_terms_days integer NOT NULL DEFAULT 30 CHECK (payment_terms_days BETWEEN 0 AND 120),
  invited uuid[] NOT NULL DEFAULT '{}', -- empty: open to every verified carrier
  notes text,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  awarded_at timestamptz,
  CHECK (valid_to >= valid_from)
);
SELECT app.enable_org_rls('freight.rfqs');

CREATE TABLE freight.rfq_lanes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  rfq_id uuid NOT NULL REFERENCES freight.rfqs(id),
  origin_code text NOT NULL,
  dest_code text NOT NULL,
  vehicle_class text NOT NULL,
  loads_per_month integer NOT NULL CHECK (loads_per_month BETWEEN 1 AND 10000),
  target_rate_minor bigint CHECK (target_rate_minor IS NULL OR target_rate_minor > 0),
  awarded_carrier_org_id uuid,
  awarded_rate_minor bigint,
  contract_id uuid REFERENCES freight.contracts(id),
  UNIQUE (rfq_id, origin_code, dest_code, vehicle_class)
);
SELECT app.enable_org_rls('freight.rfq_lanes');

-- org_id is the bidding carrier: a carrier sees only its own bids; the shipper reads them in system transactions.
CREATE TABLE freight.rfq_bids (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  rfq_id uuid NOT NULL REFERENCES freight.rfqs(id),
  lane_id uuid NOT NULL REFERENCES freight.rfq_lanes(id),
  rate_minor bigint NOT NULL CHECK (rate_minor > 0),
  capacity_per_month integer NOT NULL CHECK (capacity_per_month BETWEEN 1 AND 10000),
  note text,
  status text NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN ('SUBMITTED','AWARDED','NOT_AWARDED','WITHDRAWN')),
  submitted_by uuid,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (lane_id, org_id)
);
CREATE INDEX rfq_bids_rfq_idx ON freight.rfq_bids (rfq_id);
SELECT app.enable_org_rls('freight.rfq_bids');

-- ------------------------------------------------------------------ QuickPay
ALTER TABLE ledger.payouts ADD COLUMN quickpay_at timestamptz;
ALTER TABLE ledger.payouts ADD COLUMN quickpay_fee_minor bigint NOT NULL DEFAULT 0 CHECK (quickpay_fee_minor >= 0);

SELECT app.owner_policy(t) FROM unnest(ARRAY['exec.temperature_readings','freight.rfqs','freight.rfq_lanes','freight.rfq_bids']::regclass[]) AS t;
