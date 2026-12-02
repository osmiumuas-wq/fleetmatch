# Feature Specification: FleetMatch Phase 1 Foundation Vertical Slice

**Feature Branch:** `001-phase1-foundation`
**Created:** `2026-11-30` | **Updated:** `2026-11-30`
**Status:** Approved for Build Planning
**Governing Constitution:** [constitution.md](../../.specify/memory/constitution.md)
**Related Architecture & UI Specs:** [02 Workflows](../../docs/architecture/02-master-operational-workflows.md) · [03 Data & Ports](../../docs/architecture/03-master-data-and-integration-spec.md) · [04 Risk & Compliance](../../docs/architecture/04-risk-safety-and-compliance-constitution.md) · [06 UI Screen Inventory](../../docs/architecture/06-phase1-ui-screen-inventory-and-flows.md) · [openapi.yaml](./openapi.yaml)

---

## Problem Statement, Goals, Alternatives & Limits

### Problem Statement
Building a 20-division logistics ecosystem directly as distributed microservices introduces cross-DB settlement drift, leaking broker margins across subcontracted legs, stalled rural ePOD capture without connectivity, unverified highway dispatches, and regulatory violations under Indian GST, Income-tax Act 2025, DPDP Act 2023, and RBI PA custody directions.

### Goals & Non-Goals
* **Goals:** Deliver an end-to-end Phase 1 slice proving non-double-booking (`P2`), bilateral margin isolation (`P7`), `T-4h` & Gate-Out compliance (`P3`), offline driver continuity (`F07`/`F12`), `< 18 KB` Fastify SSR consignee ePOD (`F09`), non-commingled tri-track settlement (`P4`), DPDP crypto-shredding (`F14`), and hourly 4-way reconciliation (`F15`) inside one Modular Monolith (`DEC-001`).
* **Non-Goals:** Defer Phase 2–6 Voice AI ASR, Dual-GSP + OCR, leg-split recovery, Dual-Ring YMS, Weighbridge Edge hardware, `Temporal`, `ClickHouse`, `Blnk`/`TigerBeetle`, and `Valhalla`/`VROOM`.

### Alternatives Considered & Limits
* **Distributed Services (`Next.js` x 4 + `Temporal` + `Blnk` + `PowerSync`) in Phase 1:** Rejected because cross-DB sagas, session sprawl, and > 4 GB local stacks impede velocity prior to hitting `Article III` thresholds (`> 40 ms p99` ledger lock wait or `> 500 msg/s` outbox rate).
* **Client-Side JWKS Public Key Check Inside Mobile SQLite:** Rejected because local SQLite sits inside client runtime; unlocking deletion solely on authenticated TLS `server_receipt_id` prevents accidental row deletion while server `entry_hash` + `Ed25519` `device_signature` provide `E3` tamper evidence.
* **Operational Limits:** Detailed security/chaos tolerances live in [04 Risk & Compliance](../../docs/architecture/04-risk-safety-and-compliance-constitution.md).

---

## Deterministic Calculation Rules & Golden Test Baseline

### 1. Phase 1 Contribution-Margin Floor & Unit COGS (`P12`)
Phase 1 unit COGS baseline (`paise`):
`Mappls route lookup = 50`, `ULIP VAHAN+SARATHI amortized = 200`, `NIC EWB GSP_A = 150`, `S3 media upload = 100`, `SMS/OTP notifications = 100` (`fixed_tech_cogs_minor = 600`), plus `pa_gateway_cogs_minor = ((shipper_charge_minor * 25n + 5000n) / 10000n)` when `settlement_track = 'PA_ESCROW'` (`0n` for `OFF_ESCROW_UTR`).
Quotes MUST satisfy strictly:
`platform_fee_minor > estimated_cogs_minor` AND `estimated_cogs_minor * 100n <= (platform_fee_minor - estimated_cogs_minor) * 15n`.

### 2. Tax Golden Vectors (`div_compliance` `calcGstAndTds`)
* **Vector A:** Road GTA, Forward Charge `18%` ITC (`carrier_is_gta=true`, `itc_elected=true`), Carrier has PAN & `<= 10` truck `Sec 393(4)` decl, base = `1000000` paise (Rs 10,000) → `gst_mode = 'GTA_18_FCM_ITC'`, `gst_minor = 180000`, `irn_exempt = true`, `tds_section_code = 'IT2025_393_4_8_0PCT'`, `tds_minor = 0`, `net_carrier_payable = 1180000`.
* **Vector B:** Spot Carrier lacking PAN, RCM GTA `5%`, base = `4500000` paise (Rs 45,000) → `gst_mode = 'GTA_5_RCM'`, `gst_minor = 0` on carrier invoice (`500` bps RCM buyer liability), `tds_section_code = 'IT2025_397_2_20PCT'`, `tds_minor = 900000` (20%).
* **Vector C:** `> 10` truck Company Fleet with PAN, Rs 25,000 single trip + Rs 85,000 cumulative FY (`tds_fy_accumulators = 8500000` paise → total Rs 1,10,000 > Rs 1,00,000) → crosses threshold: `IT2025_393_1_6I_2PCT` (`2%` = `50000` paise).
* **Vector D:** NIC EWB (`flag_ewb_shipto_mandatory = false`) ignores withdrawn `5002/2323/2325/3039` blocks; setting `flag_ewb_shipto_mandatory = true` rejects invalid `Ship-To GSTIN` with `EWB_5002_SHIPTO_GSTIN_INVALID`.

---

## User Scenarios & Testing *(mandatory)*

### User Story 1 — Shipper Load Posting, Quote-Lock, Mode A/B Dispatch & Exclusive Allocation (`Priority: P1`)
Shipper posts a domestic FTL order (`div_freight.transport_orders`), validates margin floors (`P12`) returning isolated `quotes` vs `quote_carrier_offers`, publishes a cascade tender (`tenders`), lets Carriers/Proxies lock a `300s` `quote_lock` (`POST /api/v1/tenders/:id/lock`), optionally subcontracts via 3PL `handoff_ref`, and exclusively allocates a vehicle + driver (`Mode A`/`Mode B`) via CAS + PG `EXCLUDE USING gist`.

* **Why this priority:** Proves `P1`, `P2`, `P7` (shipper vs carrier vs internal margin split), `P12`, and `Mode A`/`B` support.
* **Independent Test:** Two competing requests call `POST /api/v1/tenders/:tenderId/accept` concurrently for the same vehicle (or same driver across two vehicles); exactly one returns `200 OK` with `fencing_token` and the second returns `409 CAPACITY_CONFLICT`.
* **Acceptance Scenarios:**
  1. **Given** `platform_fee_minor = 5000` and `estimated_cogs_minor = 700` (`700/4300 = 16.28% > 15%`), **When** `POST /api/v1/orders/:id/quotes` runs, **Then** API rejects with `422 MARGIN_FLOOR_VIOLATION` (`P12`).
  2. **Given** a 3PL creates downstream `TO_3pl_carrier` referencing `handoff_ref`, **When** Carrier, Driver, or Consignee fetches `GET /api/v1/trips/:id`, **Then** upstream `commercial_envelope` is omitted with `commercial_access: "REDACTED_ROLE_SCOPE"` (`P7`), and `envelope_internal_margins` stays inaccessible to `app_runtime`.
  3. **Given** an expired `quote_lock_expires_at` (`> 300s` since `POST /tenders/:id/lock`), **When** `acceptTender` submits that `quote_lock_id`, **Then** API rejects with `409 QUOTE_LOCK_EXPIRED`.
  4. **Given** a spot carrier using `execution_mode = 'B'`, **When** tender is awarded, **Then** Shipper `GET /api/v1/trips/:id` explicitly surfaces `execution_mode: "B"` before pickup (`P11`).

---

### User Story 2 — Pre-Gate Compliance, `T-4h` ULIP Refresh, Dead-Zone EWB Hold & `48h` Bank Lock (`Priority: P1`)
At `T-4h` (or synchronously on `< 4h` spot loads), compliance refreshes `ULIP` (`VAHAN`/`SARATHI`), verifies `PA_SUBMERCHANT_CPV`, pins immutable `tax_rule_snapshot_id` (`flag_config_hash`), stages `EWB Part-A`, blocks `IN_TRANSIT` gate-out until `EWB Part-B` is active (`P3`), and enforces `48h` `Payee-of-Record` cool-down locks on bank mutations (`P4`).

* **Why this priority:** Enforces `P3` (never transition to `IN_TRANSIT` unauthorized), `P10` (credential TTL expiry), and `P4` BEC fraud defense.
* **Independent Test:** Simulate `ULIP` `504` timeout → gate supervisor invokes `POST /api/v1/trips/:id/gate-clearance` setting `PROVISIONAL_E2` (`<= 24h` SLA); simulate offline driver `Part-B` loss → driver UI renders **Red Legal Hold** and Dispatcher completes `POST /api/v1/trips/:id/ewb/part-b` via `S08` (verified separately at `<= 2` UI clicks in `SC-001` extension Playwright spec).
* **Acceptance Scenarios:**
  1. **Given** an `AWARDED_PENDING_COMPLIANCE` trip whose `SARATHI_DL` `ttl_expires_at < now()`, **When** compliance worker runs, **Then** `P3` blocks dispatch and returns `422 CREDENTIAL_EXPIRED`.
  2. **Given** `PROVISIONAL_E2` exceeds `24h` without verified `E3` (including after dock arrival at `AT_PICKUP_LOADING`), **When** `pg-boss` SLA job ticks, **Then** `compliance_clearances.status` becomes `E2_OVERDUE_HOLD`, trip transitions to `COMPLIANCE_HOLD`, and Ops alert queue `S16` flags it.
  3. **Given** Tax Golden Vectors A–D (`Rule 48(4)` `5%/18%`, `Sec 393/397`, `flag_ewb_shipto_mandatory`), **When** tax evaluation runs, **Then** minor-unit outputs match golden vectors to single paise.
  4. **Given** a carrier updates `div_fleet.payee_bank_accounts`, **When** disbursement is attempted before `cooldown_until_utc` (`+48h`) and Ops sign-off, **Then** payout fails with `409 PAYEE_BANK_COOLDOWN_LOCK`.

---

### User Story 3 — Offline Driver App (`STRICT` Outbox), Device Handoff, Abort Rescue & SSR Consignee ePOD (`Priority: P1`)
Driver runs offline with one `expo-sqlite` WAL DB (`assignments_cache` + append-only `STRICT` `evidence_outbox`), supports mid-trip driver/device handoff (`F12`), captures 4-button anomaly cards or abort-and-reorder rescue (`F08`), and closes delivery via `< 18 KB` Fastify SSR Consignee ePOD (`6-digit` Dock PIN or `Offline Challenge QR` `F09`).

* **Why this priority:** Guarantees tamper-evident `E0–E5` chain continuity in zero-signal corridors without SQLite deletions or brute-forcible zero-login endpoints.
* **Independent Test:** Offline SQLite row written (`seq=1, seq=2`); raw `DELETE FROM evidence_outbox` aborts (`EVIDENCE_OUTBOX_LOCKED`); batch sync returns `QUARANTINED_E1` for `seq=2` → server stores tombstoned hash in `evidence_records`, SQLite keeps `seq=2` locked displaying *"Photo unclear — retake before leaving dock"*, and `seq=3` validates cleanly against `seq=2.entry_hash`.
* **Acceptance Scenarios:**
  1. **Given** a valid `ACCEPTED` TLS receipt with `server_receipt_id`, **When** SQLite processes receipt update, **Then** post-checkpoint delete succeeds with `0` rows remaining locked in `evidence_outbox`.
  2. **Given** mid-trip phone battery failure, **When** fleet dispatcher invokes `POST /api/v1/trips/:id/handoff` with valid OTP, **Then** `capacity_leases.fencing_token` and `trips.driver_pseudonym_id` rotate atomically and the new device chains via `prev_chain_hash` under the new `device_session_seq` epoch without triggering `E1` quarantine.
  3. **Given** `MECHANICAL_BREAKDOWN`, **When** dispatcher runs `POST /api/v1/trips/:id/abort-rescue`, **Then** trip transitions `IN_TRANSIT --> CANCELLED_ABORTED`, lease releases, and linked rescue `div_freight.transport_orders` row opens via `parent_order_id`.
  4. **Given** `/c/pod/:actionToken` receives 5 failed 6-digit Dock PIN attempts, **When** a 6th attempt arrives, **Then** endpoint hard-locks returning `403 DOCK_PIN_LOCKED` (`roToken` never grants `/c/pod` access).

---

### User Story 4 — Tri-Track Settlement, 3-Way Audit, `WORKING_CAPITAL_ADVANCE` & Memos (`Priority: P1`)
Upon `E5` ePOD (or `72h` Ops `E3` aging release via `/ops/trips/:id/e3-release`; action token initialized at `lease_end + 72h` and extended to `>= 72h` post-arrival via `transition_trip_state`), 3-Way Audit matches Rate + Proof + Invoice, settles `PA_ESCROW` vs `OFF_ESCROW_UTR` without cross-track commingling, settles isolated `WORKING_CAPITAL_ADVANCE` fuel advances via paired off-escrow credit memos (`F10`), and posts differential `Credit/Debit Memos` on post-delivery variances.

* **Why this priority:** Enforces `DEC-004` (RBI Sept 15, 2025 custody rules), `DEC-005` zero-drift double-entry math, and non-destructive dispute settlement.
* **Independent Test:** Attempt inserting mixed-track postings or mutating committed `postings`; PG triggers raise `TRACK_COMMINGLING_VIOLATION` / `LEDGER_IMMUTABLE` and emit Ops alerts.
* **Acceptance Scenarios:**
  1. **Given** a `PA_ESCROW` trip passing 3-Way Audit with verified `PA_SUBMERCHANT_CPV` and approved bank account, **When** `auditAndSettleTrip` (`APPROVE_PAYOUT`) executes, **Then** ledger drains `@escrow:trips:<id>:held` into `@carrier:<id>:pa_payable`, `@clearing:pa_escrow:tds`, `@clearing:pa_escrow:gst`, and `@platform:pa_commission_unswept`.
  2. **Given** `ISSUE_CHARGE_MEMO` post-settlement, **When** Finance Ops submits memo, **Then** original `journal_entry` stays unmodified (`COMMITTED`) and differential memo links via `parent_entry_id` + `tax_rule_snapshot_id`.
  3. **Given** diesel cash advance under `WORKING_CAPITAL_ADVANCE`, **When** offset at settlement, **Then** two same-track entries close `@advance:trips:<id>` and offset `@off_escrow:advance_recovery_memo` with zero `PA_ESCROW` touch.

---

### User Story 5 — DPDP Consent, O(1) Crypto-Shredding & Hourly 4-Way Reconciliation (`Priority: P2`)
Drivers record itemized DPDP Sec 5/6 consent (`TRIP_GPS`, `DL_VERIFICATION`, `ORDER_DOCS`); erasure requests export 72-mo GST/LR PDFs, delete `OPERATIONAL_ERASABLE` S3 media, and destroy `OPERATIONAL_ERASABLE` DEKs while leaving `CGST_72M` `structural_hash` intact; hourly jobs run **4-Way Reconciliation** (`Billing/Invoices`, `core_ledger`, `PA Bank/UTR`, `E5/Ops-E3 Custody`) with dead-man alerts.

* **Why this priority:** Verifies DPDP compliance alongside 72-month GST retention (`CGST Sec 36`) and continuous P1 escrow parity monitoring.
* **Independent Test:** Shred `OPERATIONAL_ERASABLE` DEK for a delivered trip subject → `PHONE`/`DL_NO` decrypt raises `DEK_SHREDDED` and `masked_display = '[SHREDDED]'`, S3 operational objects return 404, while `CGST_72M` `GSTIN`/`PAN` and `structural_hash` remain intact.
* **Acceptance Scenarios:**
  1. **Given** an active `DISPUTED_HOLD` or open `E1` quarantine on a subject's trip, **When** `POST /api/v1/privacy/erasure` runs, **Then** API returns `409 ERASURE_DEFERRED_ACTIVE_HOLD` alongside `cgst_archive_url`.
  2. **Given** synthetic escrow deficit where bank `PA_Escrow_Balance` sits `1` minor unit below `SUM(@escrow:trips:*:held + @carrier:*:pa_payable + @carrier:*:pa_payout_pending + @clearing:pa_escrow:tds + @clearing:pa_escrow:gst + @platform:pa_commission_unswept)`, **When** hourly recon executes, **Then** `GET /api/v1/recon/status` returns `P1_DRIFT_DETECTED`.
  3. **Given** hourly recon misses execution for `> 4200s`, **When** Prometheus evaluates `recon_job_last_success_age_seconds`, **Then** dead-man alert fires.

---

## Measurable Success Criteria (`SC-001`–`SC-008`)

* **SC-001 (Dispatcher Workflow SLA):** In Playwright against localhost `Fastify` + `Next.js 15` (`mock-adapters`), `S07` Vehicle + Driver + Mode assignment completes in `<= 4` DOM clicks (`< 30 s`), and `S08` Cloud `Part-B` rescue completes in `<= 2` DOM clicks (`< 15 s`). API CAS latency `p95 < 15 ms`.
* **SC-002 (Consignee SSR Performance):** Fastify SSR `/c/pod/:actionToken` delivers `< 18 KB` gzipped HTML+CSS payload, `< 200 ms` p95 server render, and completes Full/Shortage ePOD in `<= 3` taps after 6-digit PIN unlock (`< 15 s` simulated 3G E2E test).
* **SC-003 (Locking Chaos):** Under `k6` load (`1,000` total `POST /tenders/:id/accept` requests across `200` concurrent VUs per contention burst plus `pg-boss` `SIGKILL` fault injection), `0` double-booked vehicle or driver `capacity_leases` persist.
* **SC-004 (Confidentiality Canary):** Across Shipper, 3PL, Carrier, Driver, and Consignee queries spanning REST JSON, SSR HTML, `/driver/assignments`, `pdfkit` extraction, and CSV exports, `0` unauthorized `quotes`, `commercial_envelopes`, or `envelope_internal_margins` values appear.
* **SC-005 (Accounting & 4-Way Parity):** `0` cross-track commingling postings permitted (`100%` rejected with `TRACK_COMMINGLING_VIOLATION`) AND `0` negative minor-unit (`paise`) drift between `PA_Escrow_Balance` and `SUM(@escrow:trips:*:held + @carrier:*:pa_payable + @carrier:*:pa_payout_pending + @clearing:pa_escrow:tds + @clearing:pa_escrow:gst + @platform:pa_commission_unswept)`.
* **SC-006 (Outbox SQLite Guard):** `100%` of direct SQL `DELETE` statements against `PENDING`/`QUARANTINED_E1` `evidence_outbox` rows fail with `EVIDENCE_OUTBOX_LOCKED`, and `100%` of immutable column `UPDATE` statements fail with `EVIDENCE_OUTBOX_IMMUTABLE`.
* **SC-007 (Unit Economics):** Automated quotes enforce `platform_fee_minor > estimated_cogs_minor` AND `estimated_cogs_minor * 100 <= (platform_fee_minor - estimated_cogs_minor) * 15` on `100%` of Phase 1 orders (`Rs 0` Voice AI spend in Phase 1).
* **SC-008 (Local Container Budget):** `infra/docker-compose.dev.yml` containers (`postgres`, `pgbouncer`, `minio`, `app-api`, `mock-adapters`) operate within `<= 3,072 MB` allocated memory limits (`< 4 GB` total local host stack).
