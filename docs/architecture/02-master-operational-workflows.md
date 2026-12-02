# FleetMatch — Master Operational Workflow Specification

* **Document Role:** Constitutional Document 2 of 5 ([Constitutional Master Index](../../concepts_brief.md#3-canonical-reference-links))
* **Version:** `1.2.0` | **Date:** `2026-11-30`
* **Governing Constitution:** [constitution.md](../../.specify/memory/constitution.md)

---

## 1. Problem Statement, Scope & Lifecycle State Machine

### 1.1 Problem Statement
Road-freight workflows stall or break compliance when pre-gate statutory checks, cellular dead zones, mid-trip driver handoffs, and post-delivery weight/shortage disputes lack a unified state machine or conflate dock arrival updates with regulatory timeouts.

### 1.2 Goals & Non-Goals
* **Goals:** Define the authoritative shipment Finite State Machine (FSM) in `core_exec.trips`, document all 16 core operational workflows (`F01`–`F16`) with uniform Phase tags (`Phase 1` vs `Phase 2–6`), and eliminate unreachable states or conflicting gate triggers.
* **Non-Goals:** Documenting downstream ecosystem marketplace workflows (Divisions 8–14, 18 Food, Roadside, Fuel, Parking, Commerce, Labour, Reverse Loops, and Phase 5 `div_networkflow` VRP batching), which author in their respective Phase 2–5 feature specs (`P11`).

### 1.3 Alternatives Considered & Operational Limits
* **Single Unconditional `DISPATCHED` State:** Rejected because dock loading (`AT_PICKUP_LOADING`) must proceed even if cellular loss stalls `EWB Part-B` (`Red Legal Hold` gates `AT_PICKUP_LOADING --> IN_TRANSIT` gate-out, not loading).
* **Multi-Leg Mutation Inside Phase 1:** Rejected in favor of closing broken trips (`CANCELLED_ABORTED` settling partial verified work) paired with a linked replacement `div_freight.transport_orders` row (`parent_order_id`), deferring multi-leg `SPLIT_RECOVERY` (`Leg 1A / 1B`) to Phase 2.
* **Operational Limits:** Pre-gate regulatory clocks (`CLEARED_E3`, `PROVISIONAL_E2`, `E2_OVERDUE_HOLD`, `BLOCKED`) live inside `div_compliance.compliance_clearances.status` independently of `core_exec.trips.state` so dock movements never overwrite an active `<= 24h` `E2` SLA timer.

### 1.4 Canonical Shipment Lifecycle FSM (`core_exec.trips.state`)

```mermaid
stateDiagram-v2
    [*] --> DRAFT: Order Created (div_freight.transport_orders)
    DRAFT --> TENDERING: Tender Published (div_freight.tenders)
    TENDERING --> AWARDED_PENDING_COMPLIANCE: Carrier Locks Quote & Wins CAS + Capacity Lease
    TENDERING --> CANCELLED: Expired or Cancelled (no lease held)
    AWARDED_PENDING_COMPLIANCE --> TENDERING: Compliance Reject (lease released)
    AWARDED_PENDING_COMPLIANCE --> CANCELLED: Cancelled (capacity lease released)
    AWARDED_PENDING_COMPLIANCE --> COMPLIANCE_HOLD: ULIP Outage >24h E2 SLA missed
    AWARDED_PENDING_COMPLIANCE --> DISPATCH_CLEARED: Part-A Ready + (ULIP E3 OR Manual E2 Authorized)
    COMPLIANCE_HOLD --> DISPATCH_CLEARED: Late ULIP E3 Cleared
    COMPLIANCE_HOLD --> CANCELLED: Ops Aborts (capacity lease released)
    DISPATCH_CLEARED --> IN_YMS_STAGING: Ph 3 Yard Ring-0 Buffer Entry
    DISPATCH_CLEARED --> AT_PICKUP_LOADING: Ph 1 Direct Pickup Arrival / OTP
    IN_YMS_STAGING --> AT_PICKUP_LOADING: Ring-1 Inner Dock Assigned
    AT_PICKUP_LOADING --> COMPLIANCE_HOLD: 24h E2 SLA Expires Pre-Gate-Out
    AT_PICKUP_LOADING --> IN_TRANSIT: E3/E4 Load Proof + EWB Part-B ACTIVE + Clearance Valid (Gate-Out)
    AT_PICKUP_LOADING --> CANCELLED: Pre-Departure Abort (capacity lease released)
    IN_TRANSIT --> CANCELLED_ABORTED: Ph 1 Breakdown/Abort (lease released + linked rescue order)
    IN_TRANSIT --> SPLIT_RECOVERY: Ph 2+ Transshipment Split (Leg 1A + 1B)
    SPLIT_RECOVERY --> IN_TRANSIT: Rescue Capacity Lease + Part-B Updated
    IN_TRANSIT --> AT_CONSIGNEE_STAGING: Ph 3 Consignee Ring-0 Staging
    IN_TRANSIT --> UNLOADING_DOCK: Ph 1 Direct Consignee Dock Arrival
    AT_CONSIGNEE_STAGING --> UNLOADING_DOCK: Ring-1 Consignee Dock Check-In
    UNLOADING_DOCK --> DELIVERED_CLEAN: E5 Full Accept OR 72h Consignee Aging E3 Ops Release
    UNLOADING_DOCK --> DELIVERED_EXCEPTION: E5 Partial Shortage/Damage OR E1 Quarantine
    DELIVERED_EXCEPTION --> AUDITED_3WAY: E1 Remediated (no financial variance)
    DELIVERED_EXCEPTION --> DISPUTED_HOLD: Dispute Holdback & Evidence Packet
    DELIVERED_CLEAN --> AUDITED_3WAY: 3-Way Match Complete (Rate + Proof + Invoice)
    DELIVERED_CLEAN --> DISPUTED_HOLD: Post-Delivery Invoice/Weight/Detention Variance
    DISPUTED_HOLD --> AUDITED_3WAY: Differential Charge Memo Resolved
    AUDITED_3WAY --> DISPUTED_HOLD: Post-Audit Memo Reopened Before Settlement
    AUDITED_3WAY --> SETTLED: PA_ESCROW T+1 Batch OR OFF_ESCROW_UTR Verified
    CANCELLED_ABORTED --> AUDITED_3WAY: Verified Partial Distance / Zero-Penalty Close
    CANCELLED_ABORTED --> [*]
    CANCELLED --> [*]
    SETTLED --> [*]
```

---

## 2. Core Workflows (`F01`–`F16`)

### `F01`: Quote Generation, Margin Floor Check & Carrier Offer Projection *(Phase 1; Phase 5 ML Rates)*
1. Shipper submits Origin, Destination, Vehicle Class, Cargo Weight/Flags, Settlement Track Preference, and Time Window into `div_freight.transport_orders`.
2. `div_freight` calls `MapsRoutingProvider` (`/api/v1/maps/...`), applies Phase 1 static unit COGS (`50 paise` Maps + `200 paise` ULIP + `150 paise` EWB + `100 paise` S3 + `100 paise` SMS + `25 bps` PA gateway on `PA_ESCROW`), and asserts `P12` integer math: `platform_fee_minor > estimated_cogs_minor` AND `estimated_cogs_minor * 100 <= (platform_fee_minor - estimated_cogs_minor) * 15`.
3. **Confidential Split Storage (`P7`):** Shipper quote writes to `div_freight.quotes` (`gross_shipper_minor` only), internal margins write via `SECURITY DEFINER` RPC into `div_freight.envelope_internal_margins` (`REVOKE ALL` from `app_runtime`), and Carrier net offer writes to `div_freight.quote_carrier_offers` (**Pre-Accept Net Payout & Rail Card** showing `carrier_payable_minor`, `PA_ESCROW` vs `OFF_ESCROW_UTR`, `IT Act 2025 Sec 393/397` TDS %, and `5%/18%` GTA GST election). *(Phase 5 adds `div_intel` MDP pricing curves.)*

### `F02`: Tendering Cascade, Carrier `quote_lock` & Exclusive CAS Allocation *(Phase 1; Phase 5 Intent Pool)*
1. Shipper publishes Tender (`DRAFT --> TENDERING`); Rank 1 contracted fleets see priority offer (`15 min` default cascade TTL), cascading to Rank 2 fleets and Spot Marketplace.
2. **Carrier `quote_lock` Initiation:** When a Carrier or Proxy Dispatcher opens a tender on `S07` to coordinate a truck owner, `POST /api/v1/tenders/{tenderId}/lock` pins a configurable `QUOTE_LOCK_TTL_SECONDS` (`300s` default, max `600s`) preventing quote shift mid-call.
3. **Zero-External-IO-Under-Lock CAS (`P2`):** Inside one database transaction, `packages/div-freight` executes `UPDATE div_freight.tenders SET status='AWARDED', awarded_carrier_org_id=$c, version=version+1 WHERE tender_id=$1 AND status='OPEN' AND version=$2` (`rls_tenders_update` `WITH CHECK` permits eligible carrier award while freezing price/expiry columns), then `packages/core-exec` creates `trips`, `trip_participants`, and `capacity_leases` protected by two PG `EXCLUDE USING gist` constraints (`vehicle_id` and `driver_pseudonym_id`).
4. Server sets `lease_expires_at` (`pickup_window_end + estimated_transit_sec + 86400s` buffer; extended proactively on delayed trips) and returns `fencing_token`. *(Phase 5 keeps unconfirmed backhaul `reservation_intents` isolated per `P1`.)*

### `F03`: Multi-Tier Subcontracting Without Rate Leakage *(Phase 1)*
1. If a `BROKER_3PL` wins `TO_shipper_3pl` and re-tenders downstream (`TO_3pl_carrier`), `div_freight` links both orders via `handoff_ref`, while `core_exec` appends downstream participant rows to `core_exec.trip_participants`.
2. `execution_graph` operational state propagates across `trip_participants`; bilateral rates stay segregated inside `commercial_envelopes`, internal margins remain hidden in `envelope_internal_margins`, `packages/reports` emits per-leg `pdfkit` documents, and phone relays mask party contact numbers.

### `F04`: Proactive Pre-Gate Compliance, Spot Fast-Path & Dead-Zone EWB Hold *(Phase 1; Phase 2 Dual-GSP)*
1. At `T-24h` and `T-4h` before pickup (or immediately on Spot bookings `< 4h` to pickup), workers verify `ULIP` (`VAHAN` `7d` TTL, `SARATHI` `30d` TTL), verify `PA_SUBMERCHANT_CPV`, stage **`EWB Part-A`** via `NIC EWB GSP_A`, and pin `tax_rule_snapshot_id` + `flag_config_hash`.
2. If `ULIP` (Indian RTO/NAPIX gateway) suffers an outage, Dispatchers/Gate Supervisors invoke `POST /api/v1/trips/{tripId}/gate-clearance` with uploaded doc photo to authorize **`PROVISIONAL_E2`** in `compliance_clearances` with a strict `<= 24h` SLA countdown (`pg-boss` escalates unverified expiries to `COMPLIANCE_HOLD` even after `AT_PICKUP_LOADING`).
3. **Gate-Out Hard Interlock (`AT_PICKUP_LOADING --> IN_TRANSIT`):** Requires `ewb_part_b_status = 'ACTIVE'` AND `compliance_clearances.status IN ('CLEARED_E3', 'PROVISIONAL_E2')`. If a driver hits a dead zone during pickup, the app shows a **Red Legal Hold** and alerts online Proxy Dispatchers (`S08`) to execute `POST /api/v1/trips/{tripId}/ewb/part-b` (`GSP_A`) before highway exit. `NIC EWB` `503` outages queue Red Legal Holds and NEVER clear Gate-Out under `E2` (`P3`). *(Phase 2 adds `GSP_B` failover + automated DigiLocker OCR.)*

### `F05`: Direct Geofence Check-In & Dual-Ring YMS Scheduling *(Phase 1 Direct; Phase 3 YMS)*
1. **Phase 1:** Mobile/webhook pickup arrival stamps PostGIS origin geofence entry (`AT_PICKUP_LOADING`), followed by Gate-Out departure (`IN_TRANSIT`).
2. **Phase 3:** `div_control` Ring-0 Outer Buffers (`1–2 km`) freeze `auto-no-show` outside congested yards; `div_warehouse` Ring-1 Inner Dock Doors start deterministic detention free-time clocks and alert downstream backhaul slots on overrun.

### `F06`: Local-First Two-Pass Weighbridge Capture & Fail-Safe Barrier *(Phase 3)*
1. `div_protection` pairs site `RS-232/485` scale streams (`TRB246` class gateway) with the PoE Edge Compute Box.
2. Stability check validates `|delta_weight_kg| <= 20 kg` (`stability_tolerance_kg`) across `3s` (`stability_window_sec`) while 4 IP cameras confirm deck alignment.
3. Pass 1 (Tare) and Pass 2 (Gross) bind TPM-signed `(tare, gross, net, 4_camera_hashes, monotonic_seq, local_utc)` (`E4`), print ESC/POS slips, and pulse barrier release. Cloud loss permits signed supervisor TOTP/NFC `E2` barrier release buffered to local SSD.

### `F07`: Offline Driver Mobile App (`STRICT` Outbox), `E1` Quarantine & Tombstones *(Phase 1; Phase 2 Voice)*
1. `apps/mobile-driver` runs single-DB `expo-sqlite` WAL (`assignments_cache` + append-only `STRICT` `evidence_outbox` storing `fencing_token`, `event_type`, `device_session_seq`, `seq`, canonical UTF-8 `canonical_payload_blob`, `media_sha256`, `device_signature`, `prev_chain_hash`, `entry_hash`).
2. `BEFORE DELETE` trigger aborts whenever `OLD.ack_state IN ('PENDING', 'QUARANTINED_E1') OR OLD.server_receipt_id IS NULL`. Active transit locks UI to `<= 3` visual pictogram buttons and locks dense forms `> 15 km/h` (rolling 3-sample GPS + geofence dwell). *(Phase 2 adds `16 kbps` Opus PTT → Indic ASR under `<= Rs 5/trip` cap.)*
3. **Tombstone Chain Preservation:** Client chains `entry_hash` sequentially (`genesis = SHA256("GENESIS:" + trip_id + ":" + device_session_seq + ":" + fencing_token)`). `POST /api/v1/driver/evidence/batch` persists EVERY valid-signature submission into `core_exec.evidence_records`—even if photo blur/skew marks `ack_state = 'QUARANTINED_E1'` (or `REJECTED_SUPERSEDED`)—so subsequent `seq + 1` rows never fail `SEQ_GAP`/`HASH_MISMATCH`. `QUARANTINED_E1` stays locked on device showing *"Photo unclear — retake before leaving dock"* until resolved.

### `F08`: Telemetry Theft Correlation, 4-Button Justification & Abort/Rescue *(Phase 1 Abort; Phase 2–3 Leg Splits)*
1. Partitioned `telemetry.telemetry_pings` accepts `5-min` corridor heartbeats (escalating to `30s` on corridor exit or `> 30 min` dwell). Future-skewed timestamps `> now() + 5 min` route pre-insert into `telemetry.telemetry_quarantine`.
2. Unplanned halt triggers the **4-Button Visual Justification Card**: `Police Diversion`, `No-Entry Hold`, `Mechanical Breakdown`, or `Weather / Queue Delay`. Selecting Police, No-Entry, or Weather exempts driver SLA penalties (`P9`).
3. **Phase 1 Breakdown Rescue:** Dispatcher transitions stranded trip `IN_TRANSIT --> CANCELLED_ABORTED` (`POST /api/v1/trips/{tripId}/abort-rescue`), releases `capacity_leases`, and generates a linked replacement `transport_orders` row (`parent_order_id`). *(Phase 2 `div_recovery` introduces mid-trip `SPLIT_RECOVERY` `Leg 1A / 1B`.)*

### `F09`: Zero-Login Consignee SSR ePOD & Offline Dock Handshake *(Phase 1)*
1. `/c/track/:roToken` (`roToken`) exposes read-only ETA/state (`0` PII/rates); `/c/pod/:actionToken` (`72h` expiry, single-use `pod_consumed_at`) serves `< 18 KB` Fastify SSR HTML using native `<form method="post">` + HttpOnly session cookie after unlocking a **6-digit HMAC Dock PIN** (hard-locked at `5` failed attempts).
2. Consignee verifies truck plate, cartons, and seal number, then triggers **Full Accept** or **`<= 3`-Tap Partial Shortage/Damage** (`E5`).
3. **Offline Challenge QR & `72h` Non-Response Fallback:** Without cellular signal, Driver App (`S13`) displays an HMAC-signed **Offline Challenge QR** (`trip_id | seq | challenge_nonce | hmac`) co-entered on consignee verification or captured with paper LR photo in SQLite `evidence_outbox`. Unacknowledged online deliveries `> 72h` escalate to Ops (`S16`) for documented `E3` aging release (`UNLOADING_DOCK --> DELIVERED_CLEAN`).

### `F10`: 3-Way Freight Audit, Tri-Track Settlement & Differential Memos *(Phase 1)*
1. **3-Way Match Gate (`core_ledger`):** Reconciles (a) pinned `commercial_envelopes`, (b) `E5` ePOD (or documented Phase 1 `E3` aging override), and (c) `freight_invoices` (`Rule 48(4)` exemption OR `IRP IRN`).
2. **Non-Commingled Tracks (`DEC-004`):**
   * `PA_ESCROW`: Verified PA-CPV carriers via `Razorpay Route`; `INFLIGHT` escrow order created pre-capture (`commitInflightEntry` on `/webhooks/pa`), released to `@carrier:<org_id>:pa_payable`, swept T+1 (`payout_batches`) after bank lock verification.
   * `OFF_ESCROW_UTR`: Direct shipper-to-carrier invoice/UTR matching (`utr_reconciliations`), tracking `@off_escrow:trips:<trip_id>` vs `@off_escrow:carrier:<org_id>:payable`.
   * `WORKING_CAPITAL_ADVANCE`: Segregated `@advance:platform_funding_pool` ↔ `@advance:trips:<trip_id>`. Recovery uses two same-track balanced entries: closing `@advance:trips:<trip_id>` against `@advance:offset_cleared` while posting a matching `@off_escrow:advance_recovery_memo` credit memo—zero cross-track violation.
3. **Differential Memos:** Post-settlement adjustments post solely as new immutable entries in `div_freight.credit_debit_memos` + `core_ledger.journal_entries` (`parent_entry_id`, `tax_rule_snapshot_id`).

### `F11`: Claims, Dispute Resolution & Salvage Allocation *(Phase 1 Disputes; Phase 4 Salvage)*
1. On `DELIVERED_EXCEPTION` or post-delivery variance (`DISPUTED_HOLD`), Ops freezes only the disputed `held_minor` inside `core_ledger.disputes` and reviews chronological `E0–E5` evidence (`S16`). *(Phase 4 adds insurer APIs and conflict-checked salvage auction bids in `div_protection`.)*

### `F12`: Mid-Trip Device/Driver Handoff & Capacity Lease Rotation *(Phase 1)*
1. Fleet dispatcher invokes `POST /api/v1/trips/{tripId}/handoff` verifying replacement driver `SARATHI_DL` + OTP stored in `core_auth.verifications`.
2. `core_exec.rotate_handoff_lease()` atomically updates BOTH `core_exec.capacity_leases` (`driver_pseudonym_id`, incrementing `fencing_token`) AND `core_exec.trips` (`driver_pseudonym_id`), registers the new `device_pubkey_ed25519` (`div_fleet.drivers`), increments `device_session_seq`, and ends the prior session without breaking historical `evidence_records` chains.

### `F13`: Carrier KYC Mid-Trip Upgrade & `48h` Payee Bank Cool-Down *(Phase 1)*
1. Active in-flight trips preserve their booking-pinned settlement track; completing `PA_SUBMERCHANT_CPV` eligibility applies only to newly awarded tenders (`DEC-004`).
2. Modifying `div_fleet.payee_bank_accounts` activates a `48-hour` `cooldown_until_utc` lock + penny-drop confirmation + Finance Ops sign-off (`S17`) blocking automated PA payouts (`409 PAYEE_BANK_COOLDOWN_LOCK`).

### `F14`: DPDP Consent, O(1) Crypto-Shredding & 72-Month CGST Archival Export *(Phase 1)*
1. Drivers record itemized DPDP Sec 5/6 consent (`S10`: `TRIP_GPS`, `DL_VERIFICATION`, `ORDER_DOCS` in Phase 1; Phase 2 adds `VOICE_ASSIST`, `FAMILY_CONNECT`).
2. `POST /api/v1/privacy/erasure` checks open `DISPUTED_HOLD` / `E1` holds (returning `409 ERASURE_DEFERRED_ACTIVE_HOLD` with an active `cgst_archive_url` PDF pack if held), exports 72-month GST/LR PDFs (`packages/reports`), deletes `OPERATIONAL_ERASABLE` S3 objects, NULLs `wrapped_dek`, and scrubs `masked_display` to `'[SHREDDED]'` while retaining immutable `CGST_72M` `structural_hash` records.

### `F15`: Hourly 4-Way Financial Reconciliation & Dead-Man's Switch *(Phase 1)*
1. Hourly job (`core_ledger.reconciliation_runs`, complemented by continuous T+1 UTR/batch verification) compares 4 truth sources:
   1. **Billing/Invoices:** Committed `div_freight.commercial_envelopes` + approved `credit_debit_memos` matched against `core_ledger.freight_invoices`
   2. **Double-Entry Ledger:** `core_ledger` liability sum (`@escrow:trips:*:held + @carrier:*:pa_payable + @carrier:*:pa_payout_pending + @clearing:pa_escrow:tds + @clearing:pa_escrow:gst + @platform:pa_commission_unswept`)
   3. **Banking / PA Escrow:** External `Razorpay Route` Escrow Statement (`PA_Escrow_Balance`) & `utr_reconciliations`
   4. **Execution Custody:** Verified `E5` ePOD (or documented Phase 1 `E3` aging override) counts in `core_exec.trips`
2. Asserts `escrow_drift_minor >= 0` (`source3 - source2`) and custody count parity; any deficit (`P1_DRIFT_DETECTED`) or missing job execution (`recon_job_last_success_age_seconds > 4200s`) triggers P1 alerts (`S17`).

### `F16`: National Multimodal & Cross-Border Trade Extensions *(Phase 6)*
1. Chains road legs with `FOIS` rail, `ICEGATE` customs filings, `DCSA eBL v3.0.3 + PINT`, `DCSA T&T v2.2` container events, `NICDC LDB` port slots, `EDIFACT` fallbacks, and regional `EU`/`US`/`MENA` `PA-CB` compliance modules on top of unchanged Phase 1 `currency_code` / `TIMESTAMPTZ` / `execution_graph` primitives.
