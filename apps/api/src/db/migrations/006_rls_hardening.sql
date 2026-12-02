-- FleetMatch Ω — 006 row-level security for child tables that inherit visibility from a parent.
-- Each policy delegates to the parent's own RLS through EXISTS (the parent policies never reference the child,
-- so there is no recursion). Verified by test/security.test.ts (catalog audit).

ALTER TABLE exec.evidence_resolutions ENABLE ROW LEVEL SECURITY;
ALTER TABLE exec.evidence_resolutions FORCE ROW LEVEL SECURITY;
CREATE POLICY via_trip ON exec.evidence_resolutions FOR SELECT USING (EXISTS (SELECT 1 FROM exec.trips t WHERE t.id = trip_id));

ALTER TABLE exec.handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE exec.handoffs FORCE ROW LEVEL SECURITY;
CREATE POLICY via_trip ON exec.handoffs FOR SELECT USING (EXISTS (SELECT 1 FROM exec.trips t WHERE t.id = trip_id));

ALTER TABLE compliance.clearances ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance.clearances FORCE ROW LEVEL SECURITY;
CREATE POLICY via_trip ON compliance.clearances FOR SELECT USING (EXISTS (SELECT 1 FROM exec.trips t WHERE t.id = trip_id));

ALTER TABLE compliance.eway_bills ENABLE ROW LEVEL SECURITY;
ALTER TABLE compliance.eway_bills FORCE ROW LEVEL SECURITY;
CREATE POLICY via_trip ON compliance.eway_bills FOR SELECT USING (EXISTS (SELECT 1 FROM exec.trips t WHERE t.id = trip_id));

ALTER TABLE ledger.audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE ledger.audits FORCE ROW LEVEL SECURITY;
CREATE POLICY via_trip ON ledger.audits FOR SELECT USING (EXISTS (SELECT 1 FROM exec.trips t WHERE t.id = trip_id));

ALTER TABLE market.order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE market.order_lines FORCE ROW LEVEL SECURITY;
CREATE POLICY via_order ON market.order_lines FOR SELECT USING (EXISTS (SELECT 1 FROM market.orders o WHERE o.id = order_id));

ALTER TABLE market.order_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE market.order_events FORCE ROW LEVEL SECURITY;
CREATE POLICY via_order ON market.order_events FOR SELECT USING (EXISTS (SELECT 1 FROM market.orders o WHERE o.id = order_id));

-- Feature flags and tax snapshots are reference data: read-only for tenants.
REVOKE INSERT, UPDATE, DELETE ON core.feature_flags FROM fm_app;

-- Append-only tables also refuse TRUNCATE (row triggers do not fire on TRUNCATE).
CREATE OR REPLACE FUNCTION app.forbid_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'IMMUTABLE_RECORD: TRUNCATE on %.% is not allowed', TG_TABLE_SCHEMA, TG_TABLE_NAME USING ERRCODE = 'P0001';
END $$;
CREATE TRIGGER audit_no_truncate BEFORE TRUNCATE ON core.audit_log FOR EACH STATEMENT EXECUTE FUNCTION app.forbid_truncate();
CREATE TRIGGER trip_events_no_truncate BEFORE TRUNCATE ON exec.trip_events FOR EACH STATEMENT EXECUTE FUNCTION app.forbid_truncate();
CREATE TRIGGER evidence_no_truncate BEFORE TRUNCATE ON exec.evidence FOR EACH STATEMENT EXECUTE FUNCTION app.forbid_truncate();
CREATE TRIGGER postings_no_truncate BEFORE TRUNCATE ON ledger.postings FOR EACH STATEMENT EXECUTE FUNCTION app.forbid_truncate();
CREATE TRIGGER entries_no_truncate BEFORE TRUNCATE ON ledger.entries FOR EACH STATEMENT EXECUTE FUNCTION app.forbid_truncate();
CREATE TRIGGER weighments_no_truncate BEFORE TRUNCATE ON market.weighments FOR EACH STATEMENT EXECUTE FUNCTION app.forbid_truncate();
