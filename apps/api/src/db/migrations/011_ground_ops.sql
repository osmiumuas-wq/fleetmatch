-- FleetMatch Ω — 011 ground operations: city truck no-entry register, shipper dock calendars and appointments,
-- and the tyre register (lifecycle events, retreads, cost per km).

-- ------------------------------------------------------------------ city no-entry windows (public reference, ops-maintained)
CREATE TABLE intel.city_restrictions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  place_code text NOT NULL,
  city text NOT NULL,
  min_gvw_kg integer NOT NULL DEFAULT 0 CHECK (min_gvw_kg >= 0),
  windows jsonb NOT NULL,
  days smallint[],
  exempt text,
  scope text,
  status text NOT NULL DEFAULT 'INDICATIVE' CHECK (status IN ('IN_FORCE','INDICATIVE','PROPOSED')),
  source text,
  verified_on date,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX city_restrictions_place_idx ON intel.city_restrictions (place_code);
GRANT SELECT ON intel.city_restrictions TO fm_app;
REVOKE INSERT, UPDATE, DELETE ON intel.city_restrictions FROM fm_app;

-- ------------------------------------------------------------------ shipper docks and appointments
CREATE TABLE freight.docks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  place_code text NOT NULL,
  name text NOT NULL,
  address text,
  open_from text NOT NULL CHECK (open_from ~ '^[0-2][0-9]:[0-5][0-9]$'),
  open_to text NOT NULL CHECK (open_to ~ '^[0-2][0-9]:[0-5][0-9]$'),
  slot_min integer NOT NULL DEFAULT 60 CHECK (slot_min BETWEEN 15 AND 480),
  bays integer NOT NULL DEFAULT 2 CHECK (bays BETWEEN 1 AND 50),
  handles text NOT NULL DEFAULT 'BOTH' CHECK (handles IN ('LOADING','UNLOADING','BOTH')),
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX docks_org_place_idx ON freight.docks (org_id, place_code);
SELECT app.enable_org_rls('freight.docks');

CREATE TABLE freight.dock_appointments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  dock_id uuid NOT NULL REFERENCES freight.docks(id),
  shipper_org_id uuid NOT NULL,
  carrier_org_id uuid NOT NULL,
  trip_id uuid NOT NULL REFERENCES exec.trips(id),
  stop text NOT NULL CHECK (stop IN ('PICKUP','DROP')),
  slot_start timestamptz NOT NULL,
  slot_end timestamptz NOT NULL CHECK (slot_end > slot_start),
  status text NOT NULL DEFAULT 'BOOKED' CHECK (status IN ('BOOKED','ARRIVED','COMPLETED','MISSED','CANCELLED')),
  arrived_at timestamptz,
  late_min integer,
  booked_by uuid,
  booked_by_org_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX dock_appt_one_live ON freight.dock_appointments (trip_id, stop) WHERE status <> 'CANCELLED';
CREATE INDEX dock_appt_slot_idx ON freight.dock_appointments (dock_id, slot_start) WHERE status <> 'CANCELLED';
ALTER TABLE freight.dock_appointments ENABLE ROW LEVEL SECURITY;
ALTER TABLE freight.dock_appointments FORCE ROW LEVEL SECURITY;
CREATE POLICY dock_appt_parties ON freight.dock_appointments
  USING (shipper_org_id = (SELECT app.org_id()) OR carrier_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()))
  WITH CHECK (shipper_org_id = (SELECT app.org_id()) OR carrier_org_id = (SELECT app.org_id()) OR (SELECT app.is_platform()));

-- ------------------------------------------------------------------ tyre register
CREATE TABLE fleet.tyres (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  serial text NOT NULL,
  brand text NOT NULL,
  model text,
  size text NOT NULL,
  kind text NOT NULL DEFAULT 'NEW' CHECK (kind IN ('NEW','RETREAD')),
  cost_minor bigint NOT NULL CHECK (cost_minor >= 0),
  retread_cost_minor bigint NOT NULL DEFAULT 0 CHECK (retread_cost_minor >= 0),
  purchased_on date NOT NULL DEFAULT current_date,
  vendor text,
  status text NOT NULL DEFAULT 'IN_STOCK' CHECK (status IN ('IN_STOCK','FITTED','AT_RETREAD','SCRAPPED')),
  vehicle_id uuid REFERENCES fleet.vehicles(id),
  position text,
  fitted_odo_km integer,
  rotated_odo_km integer,
  km_run integer NOT NULL DEFAULT 0 CHECK (km_run >= 0),
  tread_mm numeric(4,1),
  retreads integer NOT NULL DEFAULT 0 CHECK (retreads >= 0),
  last_inspected_at timestamptz,
  scrap_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, serial),
  CHECK ((status = 'FITTED') = (vehicle_id IS NOT NULL AND position IS NOT NULL))
);
CREATE UNIQUE INDEX tyres_one_per_position ON fleet.tyres (vehicle_id, position) WHERE status = 'FITTED';
SELECT app.enable_org_rls('fleet.tyres');

CREATE TABLE fleet.tyre_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  tyre_id uuid NOT NULL REFERENCES fleet.tyres(id),
  kind text NOT NULL CHECK (kind IN ('PURCHASE','FIT','REMOVE','ROTATE','INSPECT','RETREAD_OUT','RETREAD_BACK','SCRAP')),
  vehicle_id uuid,
  position text,
  odometer_km integer,
  tread_mm numeric(4,1),
  pressure_psi integer,
  cost_minor bigint,
  note text,
  by_user uuid,
  at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX tyre_events_tyre_idx ON fleet.tyre_events (tyre_id, at DESC);
SELECT app.enable_org_rls('fleet.tyre_events');

SELECT app.owner_policy(t) FROM unnest(ARRAY['freight.docks','freight.dock_appointments','fleet.tyres','fleet.tyre_events']::regclass[]) AS t;
