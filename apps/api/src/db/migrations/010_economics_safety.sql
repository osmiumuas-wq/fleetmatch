-- FleetMatch Ω — 010 ground-level economics & safety: truck cost profiles (P&L, load profitability), dock
-- detention claims, state diesel prices (refuel planning), checkpoint / GST interception log.

-- ------------------------------------------------------------------ truck cost profile (owner's own numbers)
CREATE TABLE fleet.vehicle_costs (
  vehicle_id uuid PRIMARY KEY REFERENCES fleet.vehicles(id),
  org_id uuid NOT NULL,
  emi_minor_month bigint NOT NULL CHECK (emi_minor_month >= 0),
  insurance_minor_year bigint NOT NULL CHECK (insurance_minor_year >= 0),
  permit_tax_minor_year bigint NOT NULL CHECK (permit_tax_minor_year >= 0),
  driver_salary_minor_month bigint NOT NULL CHECK (driver_salary_minor_month >= 0),
  maintenance_per_km_minor integer NOT NULL CHECK (maintenance_per_km_minor >= 0),
  tyre_per_km_minor integer NOT NULL CHECK (tyre_per_km_minor >= 0),
  mileage_kmpl numeric(5,2) NOT NULL CHECK (mileage_kmpl > 0),
  diesel_per_litre_minor integer NOT NULL CHECK (diesel_per_litre_minor > 0),
  target_km_month integer NOT NULL CHECK (target_km_month > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_org_rls('fleet.vehicle_costs');

-- ------------------------------------------------------------------ dock detention claims (carrier ↔ shipper)
CREATE TABLE freight.detention_claims (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  trip_id uuid NOT NULL REFERENCES exec.trips(id),
  shipper_org_id uuid NOT NULL,
  carrier_org_id uuid NOT NULL,
  stop text NOT NULL CHECK (stop IN ('PICKUP','DROP')),
  place_code text,
  facility text,
  arrived_at timestamptz NOT NULL,
  released_at timestamptz NOT NULL,
  dwell_min integer NOT NULL,
  free_min integer NOT NULL,
  billable_min integer NOT NULL,
  day_rate_minor bigint NOT NULL,
  amount_minor bigint NOT NULL CHECK (amount_minor >= 0),
  status text NOT NULL DEFAULT 'PROPOSED' CHECK (status IN ('PROPOSED','ACCEPTED','DISPUTED','WAIVED','NO_CHARGE')),
  decided_by uuid,
  decided_at timestamptz,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (trip_id, stop)
);
CREATE INDEX detention_shipper_idx ON freight.detention_claims (shipper_org_id, created_at DESC);
CREATE INDEX detention_carrier_idx ON freight.detention_claims (carrier_org_id, created_at DESC);
ALTER TABLE freight.detention_claims ENABLE ROW LEVEL SECURITY;
ALTER TABLE freight.detention_claims FORCE ROW LEVEL SECURITY;
CREATE POLICY detention_parties ON freight.detention_claims
  USING (shipper_org_id = (SELECT app.org_id()) OR carrier_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()))
  WITH CHECK (shipper_org_id = (SELECT app.org_id()) OR carrier_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));

-- ------------------------------------------------------------------ state diesel prices (public reference, ops-maintained)
CREATE TABLE intel.fuel_prices (
  state text PRIMARY KEY,
  per_litre_minor integer NOT NULL CHECK (per_litre_minor > 0),
  as_of date NOT NULL,
  source text,
  updated_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT ON intel.fuel_prices TO fm_app;
REVOKE INSERT, UPDATE, DELETE ON intel.fuel_prices FROM fm_app;

-- ------------------------------------------------------------------ checkpoint / interception log
CREATE TABLE exec.checkpoint_stops (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  trip_id uuid REFERENCES exec.trips(id),
  driver_id uuid,
  vehicle_id uuid,
  kind text NOT NULL CHECK (kind IN ('POLICE','RTO','GST_MOBILE_SQUAD','FOREST','STATE_BORDER','WEIGHBRIDGE_CHECK','OTHER')),
  started_at timestamptz NOT NULL,
  ended_at timestamptz,
  lat double precision,
  lon double precision,
  place text,
  state text,
  docs_checked boolean,
  outcome text CHECK (outcome IN ('CLEARED','FINE_WITH_RECEIPT','GOODS_DETAINED','VEHICLE_DETAINED','UNOFFICIAL_DEMAND')),
  amount_minor bigint CHECK (amount_minor >= 0),
  receipt_ref text,
  mov_refs jsonb NOT NULL DEFAULT '{}'::jsonb,
  note text,
  file_id uuid,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX checkpoint_org_idx ON exec.checkpoint_stops (org_id, started_at DESC);
CREATE INDEX checkpoint_trip_idx ON exec.checkpoint_stops (trip_id);
SELECT app.enable_org_rls('exec.checkpoint_stops');

SELECT app.owner_policy(t) FROM unnest(ARRAY['fleet.vehicle_costs','freight.detention_claims','exec.checkpoint_stops']::regclass[]) AS t;
