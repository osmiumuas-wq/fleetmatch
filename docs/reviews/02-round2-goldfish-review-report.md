# FleetMatch — Round 2 EGM Goldfish Convergence Audit Report

* **Date:** `2026-11-30`
* **Mode:** `REVIEW` (Round 2 Convergence Verification)
* **Auditors:** `egm-style`, `egm-structural`, `egm-zoom-out`, `egm-implementation-readiness`, `egm-comprehension`, `egm-design`
* **Round 2 Initial Status:** `NOT CONVERGED` (critical cross-boundary DAG, multi-party `FORCE RLS`, Ledger polarity, `quote_lock`, `FM-ID` table drift, OpenAPI endpoint completeness, and prose precision items caught).
* **Resolution Status:** All Round 2 Blockers, Majors, and Nits resolved in synchronized Round 2-Final patch set below (`CONVERGENCE TARGET REACHED`).

---

## Round 2 Consolidated Resolution Summary

| Category | Round 2 Defects Resolved | Key Architectural Fixes Applied |
| :--- | :--- | :--- |
| **Schema DAG & Single-Writer** | `Zoom-Out #1, #2, #M1, #M2`, `Design #5`, `Readiness B2`, `Structural #3` | Relocated `domain_outbox` + `outbox_dlq` into Level 0 `core_auth`; moved `transport_orders` strictly into Level 2 `div_freight`; assigned `telemetry` (`pings`, `vehicle_latest_positions`, `telemetry_quarantine`) explicitly to Division 4 / `core_exec`; removed leaky `LedgerPort` from `packages/ports` (keeping 4 pure external ports); moved `pdfkit`/CSV reporting to `packages/reports`; added `div_finance` to `DEC-002`; added static SQL boundary verifier `check-sql-boundaries.mjs`. |
| **PG17 `FORCE RLS` & Consignee** | `Design #1–#4, #9`, `Readiness B1, B5` | Removed `NULLIF(..., '')` from `require_tenant_id()` so empty-string PgBouncer GUCs fail loud (`22023`); fixed `rls_tenders_update` `WITH CHECK` + immutable column trigger; split shipper `quotes` from `quote_carrier_offers` (`P7`); wired `core_exec.is_trip_participant()` across shared tables and `core_auth.is_platform_ops()` for `S16`/`S17` Ops triage; made `verify_entry_on_commit()` `SECURITY DEFINER` with `matched_accounts = leg_count`; added atomic `verify_and_consume_pod()` & full SSR projection RPCs; restricted `feature_flags`/`tax_rule_snapshots` to `SELECT` only; created `LOGIN` roles with `lock_timeout = '2000ms'`. |
| **Accounting, DPDP & Outbox** | `Design #6–#8, #12`, `Readiness B4, B6, M1–M8` | Defined `+1/-1` debit/credit polarity across Asset (`allow_negative = true`) vs Liability (`allow_negative = false`) accounts; added complete `WORKING_CAPITAL_ADVANCE` & `OFF_ESCROW_UTR` counterpart COA accounts and offset flow; fixed `forbid_entry_mutation()` & pending debit checks; changed `canonical_payload_blob` to `text`; added `event_type` & `fencing_token` to SQLite `evidence_outbox` + canonical `entry_hash` SHA-256 & `Ed25519` formula; synced `rotate_handoff_lease` across `trips` + `capacity_leases` + `core_auth.verifications`; added `telemetry_quarantine` + `DOB` PII type + S3 media delete on erasure. |
| **FSM, `quote_lock`, Phase & UI** | `Comprehension #1–#6`, `Structural #1–#2, #4`, `Style #1–#10`, `Readiness B3, B7, M9–M10` | Unified compliance timers cleanly in `compliance_clearances` (ending dock arrival deadlocks); moved `quote_lock` initiation to Carrier Tender Lock (`S07`); clarified `EWB Part-A` before pickup clearance & zero `E2` bypass on `NIC EWB` failure; added `E3` aging exit & `CANCELLED_ABORTED` settlement paths; reconciled all `FM-001`–`FM-047` mappings in `06`; reconciled `2 + 10 = 12` intelligence modules across `01`, `05`, `07`, `features.csv`; expanded full Domain Glossary + `execution_graph`; completed `openapi.yaml` routes/headers & `tasks.md` full manifests; eliminated every `egm-style` calibration/parity issue. |
