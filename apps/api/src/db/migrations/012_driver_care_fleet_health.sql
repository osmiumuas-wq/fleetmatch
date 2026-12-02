-- FleetMatch Ω — 012 driver care and fleet health: food profiles and hygiene reviews, preventive service plans,
-- driver walk-around inspections and job cards.

-- ------------------------------------------------------------------ food
CREATE TABLE care.food_profiles (
  driver_id uuid PRIMARY KEY REFERENCES fleet.drivers(id),
  org_id uuid NOT NULL,
  diet text NOT NULL DEFAULT 'NON_VEG' CHECK (diet IN ('VEG','JAIN','EGG','NON_VEG')),
  cuisines text[] NOT NULL DEFAULT '{}',
  health text[] NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT app.enable_org_rls('care.food_profiles');

-- One review per completed food order. Aggregates are computed in system transactions and published per outlet.
CREATE TABLE care.hygiene_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  order_id uuid NOT NULL UNIQUE REFERENCES market.orders(id),
  service_point_id uuid NOT NULL REFERENCES market.service_points(id),
  driver_id uuid,
  food_fresh boolean NOT NULL,
  water_safe boolean NOT NULL,
  toilet_clean boolean NOT NULL,
  felt_unwell boolean NOT NULL DEFAULT false,
  note text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX hygiene_reviews_sp_idx ON care.hygiene_reviews (service_point_id, created_at DESC);
SELECT app.enable_org_rls('care.hygiene_reviews');

-- ------------------------------------------------------------------ preventive maintenance
CREATE TABLE fleet.service_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicles(id),
  item text NOT NULL,
  label text NOT NULL,
  every_km integer CHECK (every_km IS NULL OR every_km > 0),
  every_days integer CHECK (every_days IS NULL OR every_days > 0),
  critical boolean NOT NULL DEFAULT false,
  last_done_km integer,
  last_done_at date,
  CHECK (every_km IS NOT NULL OR every_days IS NOT NULL),
  UNIQUE (vehicle_id, item)
);
SELECT app.enable_org_rls('fleet.service_plans');

CREATE TABLE fleet.inspections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicles(id),
  driver_id uuid REFERENCES fleet.drivers(id),
  trip_id uuid,
  kind text NOT NULL DEFAULT 'PRE_TRIP' CHECK (kind IN ('PRE_TRIP','POST_TRIP')),
  items jsonb NOT NULL,
  defects integer NOT NULL DEFAULT 0,
  critical_defects integer NOT NULL DEFAULT 0,
  odometer_km integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX inspections_vehicle_idx ON fleet.inspections (vehicle_id, created_at DESC);
CREATE INDEX inspections_driver_idx ON fleet.inspections (driver_id, created_at DESC);
SELECT app.enable_org_rls('fleet.inspections');

CREATE TABLE fleet.job_cards (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id uuid NOT NULL,
  vehicle_id uuid NOT NULL REFERENCES fleet.vehicles(id),
  source text NOT NULL CHECK (source IN ('INSPECTION','PLAN','MANUAL')),
  title text NOT NULL,
  critical boolean NOT NULL DEFAULT false,
  status text NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','IN_PROGRESS','DONE','CANCELLED')),
  inspection_id uuid REFERENCES fleet.inspections(id),
  plan_id uuid REFERENCES fleet.service_plans(id),
  cost_minor bigint NOT NULL DEFAULT 0 CHECK (cost_minor >= 0),
  vendor text,
  note text,
  opened_at timestamptz NOT NULL DEFAULT now(),
  closed_at timestamptz
);
CREATE INDEX job_cards_open_idx ON fleet.job_cards (org_id, status, opened_at DESC);
SELECT app.enable_org_rls('fleet.job_cards');

SELECT app.owner_policy(t) FROM unnest(ARRAY['care.food_profiles','care.hygiene_reviews','fleet.service_plans','fleet.inspections','fleet.job_cards']::regclass[]) AS t;
