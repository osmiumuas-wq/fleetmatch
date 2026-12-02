# FleetMatch — Risk, Safety & Compliance Constitution

* **Document Role:** Constitutional Document 4 of 5 ([Constitutional Master Index](../../concepts_brief.md#3-canonical-reference-links))
* **Version:** `1.2.0` | **Date:** `2026-11-30`
* **Governing Constitution:** [constitution.md](../../.specify/memory/constitution.md)

---

## 1. Problem Statement, Goals, Alternatives & Limits

### 1.1 Problem Statement
Indian commercial logistics networks face cross-tenant margin leakage (`P7`), unverified vehicle dispatch (`P3`), bank-change Business Email Compromise (BEC, `P4`), mutable document disputes (`P5`), driver distraction above safe speeds (`P8`), and regulatory non-compliance across GST, Income-tax Act 2025, DPDP Act 2023, and RBI PA escrow directions.

### 1.2 Goals & Non-Goals
* **Goals:** Establish binding security defenses, deterministic Indian GST/TDS tax rules, DPDP $O(1)$ crypto-shredding + S3 media deletion, **Hourly 4-Way Reconciliation** parity invariants, P1 alerts, and Phase 1 vs Phase 2+ chaos verification gates.
* **Non-Goals:** Permitting unverified `NIC EWB` departures under manual override (`P3`) or running Phase 2+ `Temporal`/`Dual-GSP` chaos gates prior to Phase 2 promotion.

### 1.3 Alternatives Considered & Operational Limits
* **Row-Level Security Without Internal Margin Table Split:** Rejected because a counterparty querying a shared row could read `platform_fee_minor`/`estimated_cogs_minor`. Splitting `div_freight.quotes`, `quote_carrier_offers`, `commercial_envelopes`, and `envelope_internal_margins` (`REVOKE ALL` from `app_runtime`) guarantees compile-time + catalog separation (`P7`).
* **Soft-Delete Flags for DPDP User Erasure:** Rejected because WAL backups and immutable evidence chains retain soft-deleted text; destroying per-subject `OPERATIONAL_ERASABLE` DEKs (`core_pii.subject_deks`), deleting operational S3 media (`MediaStoragePort.deleteObjects`), and scrubbing `masked_display` renders personal records unreadable while preserving `CGST_72M` `structural_hash` records.
* **Operational Limits:** All HTTP mutating requests bind an explicit `app.tenant_id` inside `tx.begin()` with `lock_timeout = '2000ms'`; Ops triage queues require an active `'PLATFORM'` org session (`core_auth.is_platform_ops()`).

---

## 2. Threat Model & Multi-Tenant Security Controls

| Threat Vector | Concrete Attack / Failure Scenario | Mandatory Defense |
| :--- | :--- | :--- |
| **Cross-Tenant & Margin Leakage (`P7`)** | Counterparty modifies commercial terms, inspects margins, or `PgBouncer` reuses empty `app.tenant_id`. | Split `quotes` vs `quote_carrier_offers` vs `commercial_envelopes` vs internal-only `envelope_internal_margins` (`REVOKE ALL` from `app_runtime`); fail-loud `core_auth.require_tenant_id()` raising `22023` on empty string; `fm_pg_pool_stale_guc_detected_total` pre-tx guard; non-superuser `fleetmatch_api`; zero rates in outbox/SSR/SQLite/OTel. |
| **Double-Brokering & Unauthorized Handoff** | Unverified carrier sends unauthorized vehicle or swaps phones mid-corridor. | `T-4h` VAHAN/SARATHI checks (`div_trust`), OTP/plate verification, explicit linked `TO_3pl_carrier` order via `handoff_ref` (`F03`), and OTP-validated `rotate_handoff_lease()` (`F12`). |
| **BEC & Payout Diversion Fraud (`P4`)** | Attacker swaps payout bank account right before settlement run. | **Payee-of-Record Lock (`F13`):** Modifying `div_fleet.payee_bank_accounts` locks automated disbursements for `48 hours` (`cooldown_until_utc`) pending penny-drop check + Finance Ops approval (`S17`). |
| **Mutable ePOD & Consignee PIN Brute Force (`P5`)** | Attacker edits PDF receipts or brute-forces PIN on unauthenticated `/c/pod/:actionToken`. | Native SSR HTML capture (`/c/pod/:actionToken`) + driver `STRICT` outbox SHA-256/`Ed25519` chain; atomic `SECURITY DEFINER` `unlock_pod_pin()` + `verify_and_consume_pod()` enforces HMAC-SHA256 **6-digit Dock PIN** locking at `5` failed attempts + `action_token_expires_at` (`lease_end + 72h`, extended via `transition_trip_state` to `GREATEST(action_token_expires_at, now() + 72h)` on dock arrival) + single-use `pod_consumed_at`; `pdfkit` (`packages/reports`) exports signed immutable snapshots. |
| **In-Transit Pilferage / Unplanned Halts** | Unauthorized roadside unloading or unexplained corridor halt. | Unplanned dwell `> 30 min` or route exit escalates GPS frequency and triggers 4-Button Visual Justification (`F08`); unacknowledged stops alert Ops (`S16`). *(Phase 3 adds BLE door sensors.)* |
| **Weighbridge Serial Spoof (`Phase 3`)** | Inline `RS-232` weight spoofing or partial-axle roll-on fraud. | Edge NVR atomically binds scale `20 kg / 3s` stability lock + inductive sensors + 4 camera keyframes into one TPM-signed packet (`F06`). |

---

## 3. Privacy & Statutory Regulatory Matrix

### 3.1 India DPDP Act 2023 & Rules 2025 (`DEC-007`)
* **Lawful Basis & Timeline Separation:** FleetMatch operates strictly under **Section 5 (Itemized Notice)** and **Section 6 (Explicit Verifiable Consent)**. Statutory Consent Manager interoperability rules activate from Nov 2026 under Government of India rules, with full Section 8 penalty enforcement commencing May 13, 2027. Phase 1 ships local audio-visual consent (`S10`) and $O(1)$ crypto-shredding immediately (`TRIP_GPS`, `DL_VERIFICATION`, `ORDER_DOCS`); Phase 2 adds `VOICE_ASSIST`, `FAMILY_CONNECT`, and external Consent Manager adapters.
* **Accessible Driver Consent UX:** Drivers receive spoken pre-recorded local audio + illustrated purpose cards verified by driver SIM OTP (`core_auth.verifications`), preventing broker proxy consent.
* **Tiered Crypto-Shredding & Media Deletion (`core_pii`):**
  * `subject_deks` keys rows by `(subject_pseudonym_id, retention_tier)` with deterministic field mapping: `{PHONE, EMAIL, SELFIE, ANPR_MEDIA, GPS_TRACE_DEK} -> OPERATIONAL_ERASABLE`, `{LEGAL_NAME, PAN, GSTIN, DL_NO, DOB, AADHAAR, BANK_ACCT} -> CGST_72M`, and disputed/held subjects escalated to `LEGAL_HOLD`; `wrapped_dek` uses `AES-256-GCM` master key `PII_MASTER_KEY_HEX` w/ 12-byte IV + 16-byte auth tag.
  * `structural_hash = SHA256(jurisdiction_code + "|" + subject_pseudonym_id + "|" + retention_tier + "|" + sorted_tax_ids_csv)` (where `sorted_tax_ids_csv` joins lexicographically sorted non-empty tax IDs with `','`, or `''` if absent) computes on creation so immutable statutory proof survives `OPERATIONAL_ERASABLE` shredding.
  * Erasure (`POST /api/v1/privacy/erasure`) checks active `DISPUTED_HOLD` / `E1` holds (`409` w/ `cgst_archive_url`), exports 72-mo PDF archive, calls `MediaStoragePort.deleteObjects()` for `OPERATIONAL_ERASABLE` S3 media (`SELFIE`, pickup verification photos), NULLs `wrapped_dek`, and scrubs `masked_display` to `'[SHREDDED]'`.

### 3.2 Tax, Statutory & Custody Decision Matrix (`DEC-003`, `DEC-004`)
* **RBI PA Custody Rules (Sept 15, 2025):** Verified PA-CPV carriers enter `PA_ESCROW` (`Razorpay Route`); un-onboarded spot carriers use `OFF_ESCROW_UTR`; fuel/bata advances stay inside `WORKING_CAPITAL_ADVANCE`.
* **Half-Up Integer Bps Math:** `tax_minor = (base_minor * BigInt(rate_bps) + 5000n) / 10000n`.
* **56th GST Council GTA & IRP e-Invoice Matrix (Effective Sept 22, 2025):**

| Scenario Inputs (`carrier_is_gta`, `itc_elected`, `multimodal_has_air`, `entity_aato_gt_5cr`) | Resolved `gst_mode` | `gst_rate_bps` | `irn_exempt` | Statutory Basis |
| :--- | :--- | :---: | :---: | :--- |
| Road GTA, RCM (Shipper pays tax directly) | `GTA_5_RCM` | `500` (5%) | `true` | `Rule 48(4)` / `54(3)` GTA IRN exemption |
| Road GTA, Forward Charge without ITC | `GTA_5_FCM_NO_ITC` | `500` (5%) | `true` | `56th GST Council` (`Rule 48(4)` exempt) |
| Road GTA, Forward Charge with full ITC | `GTA_18_FCM_ITC` | `1800` (18%) | `true` | Raised from 12% → 18% (`Rule 48(4)` exempt) |
| Multimodal Freight (Road+Rail/Water, no Air) | `MULTIMODAL_5` | `500` (5%) | `false` *(if >5Cr AATO non-GTA)* | `56th GST Council` restricted 5% ITC |
| Multimodal Freight (any Air leg) | `MULTIMODAL_18` | `1800` (18%) | `false` *(if >5Cr AATO)* | `56th GST Council` 18% full ITC |
| FleetMatch Platform / SaaS Commission Invoice | `PLATFORM_18` | `1800` (18%) | `false` *(when platform AATO > Rs 5 Cr)* | Taxable B2B service requiring IRP IRN |

* **NIC E-Way Bill (`v1.03`) Hold Feature Flag:** Under GSTN's July 29–30, 2026 advisory placing `Ship-To GSTIN` blocks (`5002`, `2323`, `2325`, `3039`) on indefinite hold, `flag_ewb_shipto_mandatory` defaults to **`false`** tracked via deterministic SHA-256 `config_hash = SHA256(JCS({"blocked_codes":["5002","2323","2325","3039"],"enabled":false}))` (`aa6560bc...`) seeded in `core_auth.feature_flags`, while `tax_rule_snapshots.flag_config_hash` pins `SHA256(JCS({"eway_threshold_inr_paise":5000000,"gst_mode":"56TH_COUNCIL_DUAL_RATE","tds_194c_huf_ind_bps":100,"tds_194c_other_bps":200}))` (`a89fb08c...`).
* **Income-tax Act, 2025 Section 393 / 397 TDS Matrix (Effective April 1, 2026):**
  * `IT2025_397_2_20PCT` (`2000` bps): Missing/unverified PAN (`Sec 397(2)`).
  * `IT2025_393_4_8_0PCT` (`0` bps): Valid PAN + verified `TDS_393_4_DECL` (`owned_vehicles_count <= 10`, `CHECK` enforced).
  * `IT2025_393_1_6I_1PCT` (`100` bps) / `_2PCT` (`200` bps): `> 10` trucks (or no decl) Individual/HUF (`1%`) vs Company/Firm (`2%`) when single > Rs 30,000 OR cumulative FY `div_compliance.tds_fy_accumulators` > Rs 1,00,000.

---

## 4. Driver Safety & Explainable Trust (`P8`, `P9`)

* **GPS + Dwell Speed-Lock UX:** Driver forms lock whenever rolling 3-sample GPS speed exceeds `15 km/h` outside a stationary geofence dwell (`min touch target 56x56 dp`).
* **Mandatory Rest & Penalty Exemption (`P9`):** Selecting `Police Diversion`, `No-Entry Hold`, or `Weather / Queue Delay` on `S12` (`F08`) immediately exempts automated transit SLA penalties.
* **Explainable TrustGraph:** Verification downgrades link to timestamped events (`VERIFICATION_EXPIRED`, `E1_UNRESOLVED`). *(Phase 2–3 adds structured partner QA audits & formal human appeal workflows under `div_trust.appeals`.)*

---

## 5. SRE Reconciliation Monitors, Fault Recovery & Chaos Scope

### 5.1 P1/P2 Monitors & `F10` Cashflow Recovery
| Monitor / Invariant | Cadence / Threshold | Severity |
| :--- | :--- | :---: |
| **Track Isolation:** `off_escrow_flow_touching_pa_escrow_total` | `> 0` | **P1 Page** |
| **Escrow Coverage Invariant:** `PA_Escrow_Balance >= SUM(@escrow:trips:*:held + @carrier:*:pa_payable + @carrier:*:pa_payout_pending + @clearing:pa_escrow:tds + @clearing:pa_escrow:gst + @platform:pa_commission_unswept)` | `escrow_drift_minor < 0` | **P1 Page** |
| **4-Way Recon Dead-Man's Switch:** `recon_job_last_success_age_seconds` | `> 4200s` (initial pre-first-run sentinel `999999`) | **P1 Page** |
| **RLS / Pool Safety:** `fm_rls_context_missing_total` / `fm_pg_pool_stale_guc_detected_total` | `> 0` | **P1 Page** |
| **Partition Headroom:** Next `2` monthly partitions pre-created ahead of UTC clock | `< 2` pre-created months | **P1 Page** |
| **`E1` Quarantine SLA:** `fm_evidence_quarantine_backlog_age_seconds_max` | `> 14400s` (4h) on active trip | **P2 Alert** |
| **Sovereign API Canaries:** `ULIP`, `NIC EWB GSP_A`, `Razorpay Route` synthetic probes | `3` consecutive fails | **P2 Alert** |

* **PA Capture vs Ledger Crash Recovery (`F10`):** Before invoking `PaymentRailAdapter.createEscrowOrderIntent()`, `core_ledger` inserts an `INFLIGHT` escrow hold entry (`pending_credit_minor`). On webhook confirmation (`POST /api/v1/webhooks/pa`), `commitInflightEntry()` promotes `INFLIGHT -> COMMITTED`; orphaned captures reconcile cleanly via hourly `reconciliation_runs`.

### 5.2 Phased Chaos & Continuity Targets
* **Phase 1 RPO/RTO Targets:** Multi-AZ PG17 synchronous primary/replica (`RPO 0`, `RTO_SRE <= 15 min`). Committed local `expo-sqlite` WAL writes survive mobile app crashes and OS restarts (`RPO 0` for persisted app storage prior to flash hardware loss or app uninstall).
* **Phase 1 Chaos Gate:** `PgBouncer` pool churn + empty GUC fail-loud check, `pg-boss` `SIGKILL` mid-job leaving outbox replay idempotent, PA capture crash rollback, `ULIP 504` → manual `E2` fallback, and `node:sqlite` `BEFORE DELETE` trigger tampering + `E1` tombstone chain continuity. *(Phase 2+ extends to `Temporal` `ReplayTest`, `Dual-GSP` cutover, and `2G` PTT voice stress.)*
