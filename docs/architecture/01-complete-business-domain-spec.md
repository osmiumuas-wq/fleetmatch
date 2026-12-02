# FleetMatch — Complete Business Domain Specification

* **Document Role:** Constitutional Document 1 of 5 ([Constitutional Master Index](../../concepts_brief.md#3-canonical-reference-links))
* **Version:** `1.2.0` | **Date:** `2026-11-30`
* **Governing Constitution:** [constitution.md](../../.specify/memory/constitution.md)

---

## 1. Problem Statement, Goals, Alternatives & Limits

### 1.1 Problem Statement
Indian road-freight coordination spans 20 operational verticals where point Transport Management Systems (TMS) fail at physical–digital custody boundaries: unverified spot trucks bypass statutory fitness checks, multi-tier brokers leak commercial margins, mobile network dead zones halt Electronic Proof of Delivery (ePOD) uploads, cash/escrow mixing violates RBI Payment Aggregator rules, and siloed risk controls create disputes without shared evidence chains.

### 1.2 Goals & Non-Goals
* **Goals:** (1) Assign one authoritative writer module per table, ledger namespace, and domain command across all 20 divisions (`DEC-002`); (2) unify all 10 Risk & Assurance workflows over a shared Level 0 `core_auth.domain_outbox` bus; (3) enumerate all **12 ecosystem participant types** and **6 physical–digital operational seams**; (4) separate Phase 1 foundation execution strictly from Phase 2–6 expansion packs.
* **Non-Goals:** Owning fleet trucks, warehouses, weighbridges, fuel pumps, or insurance balance sheets; exposing upstream broker rates (`P7`) across subcontracted legs; shipping Phase 2–6 subsystems inside Phase 1 builds.

### 1.3 Alternatives Considered & Operational Limits
* **20 Independent Microservices on Day 1:** Rejected because cross-database sagas, distributed network hops, and multi-plane observability setup delay Phase 1 vertical-slice delivery and break ACID `core_ledger` + `domain_outbox` atomicity (`SC-008` requires local stack `<= 3,072 MB`). A DAG-enforced Modular Monolith (`dependency-cruiser` + `check-sql-boundaries.mjs`) preserves future extraction boundaries at zero Day-1 distributed overhead.
* **Single Shared Schema Without Commercial Splitting:** Rejected because row-level security alone cannot conceal broker `amount_minor` or internal `platform_fee_minor` / `estimated_cogs_minor` columns on shared trip reads (`P7`).
* **Operational Limit (`Phase 1`):** Multi-party execution state shares only non-monetary tables (`core_exec` + `telemetry`), isolating carrier offers and shipper quotes in separate `div_freight` tables and keeping internal margins inaccessible to `app_runtime`.

### 1.4 Ecosystem Pillars
* **20 Business Divisions** organized across 6 release phases
* **12 Participant Types:** (1) Shipper / Consignor, (2) 3PL / Freight Broker, (3) Fleet Owner / Carrier Org, (4) Driver, (5) Consignee / Receiver, (6) Yard / Warehouse Gate Operator, (7) Weighbridge Operator / Owner, (8) Equipment / Container Lessor, (9) Food / Fuel / Rest / Maintenance Merchant, (10) Customs Broker / Port Agent, (11) Insurer / Finance Partner, and (12) Platform Risk & Finance Ops Administrator
* **10 Cross-Cutting Assurance Systems** under the Risk & Assurance Centre
* **Offline-First Driver Mobile App** (`Mode A` Mobile App, `Mode B` Proxy/SMS/Webhook, `Mode C` Phase 3 Hardware Edge)
* **12 Intelligence Modules (Modules 1–11 Analytics/ML + Module 12 SimPy/NetworkX Digital Twin)**
* **6 Physical–Digital Operational Seams** (Section 5)

---

## 2. Single-Writer Ownership Matrix Across All 20 Divisions

> **Ownership Rule (`DEC-002`):** Every table, ledger account namespace, and command has one authoritative writer schema. Level 0 shared platform kernel (`core_auth`, `core_pii`) serves outbox/identity/vault primitives across all modules; Level 1–3 operational modules never invert the downward DAG (`Section 3`).

| # | Division | Schema & Writer Package | Primary Domain Scope & Disambiguated Ownership | Authoritative Entities Owned | Revenue Streams | Activation Phase |
| :-: | :--- | :--- | :--- | :--- | :--- | :---: |
| **1** | **Freight Network** | `div_freight` (`packages/div-freight`) | FTL/PTL orders, RFQs, margin-floored shipper quotes (`quotes`), carrier net payout previews (`quote_carrier_offers`), cascade tenders (`tenders`), 3PL `handoff_ref` subcontracting, bilateral `commercial_envelopes`, internal-only `envelope_internal_margins`, differential `credit_debit_memos`. *(Contract versions expand in Ph 2 under `div_freight`.)* | `transport_orders`, `quotes`, `quote_carrier_offers`, `tenders`, `commercial_envelopes`, `envelope_internal_margins`, `credit_debit_memos`, `contract_rate_cards` | Marketplace take-rate, SaaS TMS subscriptions | **Phase 1** |
| **2** | **Fleet Network** | `div_fleet` (`packages/div-fleet`) | Carrier profiles (`carrier_profiles`), vehicles (`vehicles`), drivers (`drivers`), `Sec 393(4)` `<= 10` truck declarations, `payee_bank_accounts` w/ `48h` cool-down lock, and Phase 4 vehicle lifecycle disposal/service logs. | `carrier_profiles`, `vehicles`, `drivers`, `payee_bank_accounts`, `vehicle_lifecycle_records` | Fleet SaaS subscriptions, lifecycle compliance packs | **Phase 1** (Core Registry) / **Phase 4** (Lifecycle) |
| **3** | **NetworkFlow** | `div_networkflow` *(Phase 5)* | Spatial indexing (`H3`), batch VRP & triangular backhaul chaining (`VROOM` / `OR-Tools`), speculative driver backhaul `reservation_intents`. Consumes rate policy predictions from `div_intel`. | `chain_plans`, `vrp_batches`, `reservation_intents` | Priority matching & backhaul spread fees | **Phase 5** *(Phase 1 uses `div_freight` FTL quoting)* |
| **4** | **Control Tower** | `core_exec` + `telemetry` (`packages/core-exec`), `div_control` *(Phase 3)* | **Phase 1:** Trip execution (`trips`, `trip_participants`, `capacity_leases`, `evidence_records`, `execution_graph`), Zero-Login Consignee SSR ePOD, abort/rescue replacement triggers, and partitioned trip telemetry (`telemetry_pings`, `vehicle_latest_positions`, `telemetry_quarantine`, `v_tenant_pings`). **Phase 2+:** Multi-leg/milestone splits (`trip_legs`, `trip_milestones`). **Phase 3 `div_control`:** Ring-0 Perimeter Yard Buffers (`1–2 km`) & detention clocks. | `core_exec.{trips, trip_participants, capacity_leases, evidence_records}` *(Phase 1)*; `core_exec.{trip_legs, trip_milestones}` *(Phase 2+)*; `telemetry.{telemetry_pings, vehicle_latest_positions, telemetry_quarantine}`; `div_control.{yard_buffers, detention_clocks}` | Control tower SaaS, yard perimeter telemetry SaaS | **Phase 1** (`core_exec` + `telemetry`) / **Phase 3** (`div_control` Ring-0 YMS) |
| **5** | **RecoveryGrid** | `div_recovery` *(Phase 2–3)* | Breakdown triage, **Phase 2** manual mid-trip multi-leg transshipment splits (`Leg 1A / 1B`) & rescue dispatch, and **Phase 3** automated Business Continuity / rerouting recovery plans. *(Phase 1 uses `core_exec` `CANCELLED_ABORTED` + `div_freight` linked `parent_order_id` replacement.)* | `incidents`, `recovery_plans`, `transshipment_splits`, `rescue_dispatches` | Emergency recovery coordination fee, SLA plans | **Phase 2** (Leg Splits) / **Phase 3** (Auto Rescue) |
| **6** | **Warehouse Network** | `div_warehouse` *(Phase 3)* | Warehouse discovery, cold/dry storage bookings, cross-docking, **Ring-1 Inner Dock Door Scheduling**, `ASN`/`DN` handling, cycle counts & facility audit checks. | `warehouses`, `storage_bookings`, `dock_doors`, `dock_appointments`, `asn_records`, `dn_records` | Storage commission, WMS connector SaaS | **Phase 3** |
| **7** | **Container & Equipment Network** | `div_container` *(Phase 3 / Phase 6)* | Empty ISO container, flatbed trailer, and chassis rentals, repositioning, cleaning/inspection, and Phase 6 **EXIM Free-Time & Demurrage Clocks** (`NICDC LDB` / `DCSA`). | `equipment_assets`, `equipment_leases`, `demurrage_clocks` | Equipment rental commission, EXIM demurrage alerts | **Phase 3** (Domestic Trailers) / **Phase 6** (EXIM Demurrage) |
| **8** | **Food Network** | `div_food` *(Phase 2)* | Highway dhabas, driver meals, scheduled tiffins, bulk fleet meal plans, drinking water, groceries (headless catalog behind API service boundary). | `food_merchants`, `menu_catalog`, `meal_orders`, `tiffin_subscriptions` | Merchant commission, fleet meal plans | **Phase 2** |
| **9** | **Roadside Network** | `div_roadside` *(Phase 2)* | Mobile mechanics, tyre repair/replacement, towing, battery service, emergency roadside repairs, spare-part drop dispatch. | `roadside_providers`, `repair_tickets`, `tow_dispatches` | Dispatch/lead fee, fleet roadside subscription | **Phase 2** |
| **10** | **Fuel & Energy Network** | `div_energy` *(Phase 2 / Phase 3)* | Diesel/CNG/LNG stations, DEF, fuel-card/advance authorization receipts, and Phase 3 **EV Yard Charging (`OCPP 1.6J/2.0.1`)**. | `energy_stations`, `fuel_authorizations`, `ev_charging_sessions`, `fuel_receipts` | Fuel rebates, EV session fee, fuel analytics | **Phase 2** (Fuel) / **Phase 3** (EV OCPP) |
| **11** | **Parking & Rest Network** | `div_parking` *(Phase 2)* | Verified truck parking lots, TAPA safe-corridor stops, dormitories, washrooms, showers, laundry reservations. | `rest_facilities`, `parking_slots`, `facility_bookings` | Booking fee, fleet safe-corridor pass | **Phase 2** |
| **12** | **DriverCare Network** | `div_drivercare` *(Phase 2 / Phase 4)* | **Driver Family Connect** (consent-gated trip/SOS updates), Expense/Income Managers, multilingual Assistance Desk, PTT Indic Voice AI, and Phase 4 **Driver Training, Safety Certifications & Job Referrals**. | `driver_expenses`, `family_consent_links`, `support_desks`, `training_courses`, `driver_certifications`, `job_postings` | Training placement fee, welfare referral fee, fleet HR SaaS | **Phase 2** (Care/Desk/Voice) / **Phase 4** (Training/Jobs) |
| **13** | **Commerce Network** | `div_commerce` *(Phase 2 / Phase 4)* | Spare parts, tyres, batteries, consumables, and Phase 4 **New & Used Commercial Vehicle Marketplace & Valuation** (linked to `div_fleet` inspection history). | `commerce_catalog`, `spare_orders`, `vehicle_listings`, `vehicle_valuations` | Marketplace take-rate, classifieds/inspection fee | **Phase 2** (Spares) / **Phase 4** (Vehicle Resale) |
| **14** | **Labour Network** | `div_labour` *(Phase 3)* | Loading/unloading crews, packers, forklift/crane/MHE rentals, shift scheduling, `E3`/`E4` completion proof & shift payout links. | `labour_crews`, `mhe_equipment`, `shift_bookings`, `completion_proofs` | Booking fee, equipment rental margin | **Phase 3** |
| **15** | **Financial Network** | `core_ledger` (`packages/core-ledger`), `div_finance` *(Phase 4 / Phase 6)* | **Phase 1 `core_ledger`:** Double-entry `BIGINT` ledger, Tri-Track RBI custody (`PA_ESCROW`, `OFF_ESCROW_UTR`, `WORKING_CAPITAL_ADVANCE`), 3-Way Audit, `disputes` holdbacks, 4-Way Hourly Recon. **Phase 4 `div_finance`:** Factoring/`TReDS` & vehicle finance referrals. **Phase 6:** Cross-border `PA-CB` (`ICA`/`ECA`). | `core_ledger.{accounts, journal_entries, postings, freight_invoices, three_way_audits, payout_batches, utr_reconciliations, reconciliation_runs, disputes}`; `div_finance.{factoring_requests, finance_referrals}` | Payment spreads, factoring/referral fees, recon SaaS | **Phase 1** (`core_ledger`) / **Phase 4** (`div_finance`) / **Phase 6** (`PA-CB`) |
| **16** | **Cargo Protection Network** | `div_protection` *(Phase 3 / Phase 4)* | **Phase 3:** Two-pass Weighbridge Edge Capture, overloading alerts, pre/post-load inspections, OS&D theft/shortage claims packets. **Phase 4:** Cargo Insurance APIs & salvage auction bidding. | `weigh_events`, `cargo_inspections`, `weight_discrepancies`, `osd_reports`, `insurance_policies`, `claims`, `salvage_lots` | Insurance brokerage/tech fee, inspection fee | **Phase 3** (Weighbridge/OS&D) / **Phase 4** (Insurance/Salvage) |
| **17** | **Trade & Compliance Network** | `div_compliance` (`packages/div-compliance`) | **Phase 1:** `ULIP` (`VAHAN`/`SARATHI`), single-GSP `NIC EWB v1.03` (`GSP_A`), `56th GST 5%/18%` & `Rule 48(4)` IRN rules, `IT Act 2025 Sec 393/397`, immutable `tax_rule_snapshots`, FY accumulators. **Phase 2:** Dual-GSP failover (`GSP_B`) + DigiLocker OCR `E2`. **Phase 6:** `ICEGATE`, port slots, `DCSA eBL`, `EDIFACT`. | `tax_rule_snapshots`, `tds_fy_accumulators`, `eway_bills`, `compliance_clearances`, `document_retention_refs`, `customs_filings` | Compliance SaaS, customs/EXIM workflow fee | **Phase 1** (GST/TDS/EWB/ULIP) / **Phase 2** (Dual-GSP/OCR) / **Phase 6** (Customs/DCSA) |
| **18** | **Reverse Logistics Network** | `div_reverse` *(Phase 3 / Phase 5)* | Rejected cargo reverse pickups, **Returnable Packaging & Reusable Pallet/RTI Circular Loops (`GS1 EPCIS`)**, scrap transport, and Phase 5 **EPR & Hazardous Waste Manifests**. | `return_orders`, `rti_pallet_loops`, `epr_manifests`, `waste_consignments`, `refurb_lots` | Reverse-logistics margin, EPR reporting SaaS | **Phase 3** (Returns/RTIs) / **Phase 5** (EPR/Waste) |
| **19** | **TrustGraph & Privacy** | `core_pii` (`packages/core-pii`) + `div_trust` (`packages/div-trust`) | **Phase 1 `core_pii`:** DPDP tokenized vault + `(subject_pseudonym_id, retention_tier)` DEK crypto-shredding (`OPERATIONAL_ERASABLE`, `CGST_72M`, `LEGAL_HOLD`). **Phase 1 `div_trust`:** Verification TTL credentials, DPDP consent ledger, `E1` quarantine triage. **Phase 2–3:** Partner QA safety audits & TrustGraph appeals. | `core_pii.{subject_deks, pii_vault}`; `div_trust.{verification_credentials, consent_records, quarantine_queue_e1, qa_audits, sla_scorecards, appeals}` | Verification/audit fee, enterprise SLA tier | **Phase 1** (Vault/Consent/Creds/`E1`) / **Phase 2–3** (QA/Appeals) |
| **20** | **Intelligence Network** | `div_intel` *(Phase 2 / Phase 5)* | **12 Intelligence Modules:** **Phase 2 (2):** `Carbon Intelligence` (`ISO 14083 / GLEC`) + `Internal Corridor BI`. **Phase 5 (10):** `Demand`, `Supply`, `Market Rate MDP`, `Cargo Risk`, `Route Risk`, `Fleet Health J1939`, `Fuel`, `Warehouse Queue`, `Driver Workload HOS`, and `Network Simulation / Digital Twin` (`SimPy` + `NetworkX`). | `telemetry_lake`, `feature_snapshots`, `rate_predictions`, `carbon_tce_reports`, `twin_simulations`, `risk_alerts` | Carbon/ESG SaaS, predictive rate/fleet intelligence | **Phase 2** (Carbon + BI) / **Phase 5** (9 ML + Twin) |

---

## 3. Module Dependency DAG (Zero Circular Dependencies)

```text
Level 0 (Platform Kernel):        core_auth (Better-Auth, Orgs, Idempotency, Flags, Outbox, DLQ) · core_pii (DPDP DEKs & Vault)
                                              │
Level 1 (Master Assets & Trust):  div_fleet (Vehicles, Drivers, Payee Accounts) · div_trust (Credentials, Consent, E1)
                                              │
Level 2 (Commerce & Compliance):  div_freight (Orders, Quotes, Carrier Offers, Tenders, Envelopes, Memos) · div_compliance (Tax, TDS, EWB)
                                              │
Level 3 (Execution & Settlement): core_exec (Trips, Participants, Leases, Evidence) · telemetry (Pings, Positions, Quarantine) · core_ledger (Accounts, 3-Way Audit, Disputes, Recon)
                                  + Ph 2-3 Extensions: div_recovery · div_control (Ring-0 YMS) · div_protection (Weighbridge/OS&D)
                                              │
Level 4 (Ecosystem & Reporting):  packages/reports (pdfkit) · div_food · div_roadside · div_energy · div_parking · div_drivercare · div_commerce · div_labour · div_warehouse · div_container · div_reverse · div_finance
                                              │
Level 5 (Read-Only Intelligence): div_intel (ClickHouse / 12 Modules incl. Digital Twin) · div_networkflow (Ph 5 H3 / VROOM VRP)
```

*Strict Rule:* Level `N` modules invoke only Level `<= N` packages or emit asynchronous events into Level 0 `core_auth.domain_outbox` (`OutboxWriter.appendEvent(tx, ...)`). Level 0–2 modules NEVER import or synchronously query Level 3+ modules.

---

## 4. FleetMatch Risk & Assurance Centre (10 Cross-Cutting Systems)

| Assurance System | Authoritative Schema Owner | Core Mechanism | Activation Phase |
| :--- | :--- | :--- | :---: |
| **Dispute Resolution** | `core_ledger` + `div_protection` *(Ph 4)* | Automated `E0–E5` evidence packet view + Shipper/Carrier claim triage + escrow holdback freeze & differential memo resolution. | **Phase 1** (Holdback/Memos) / **Phase 4** (Insurer Claims) |
| **Contract Intelligence** | `div_freight` | Rate snapshots (`Ph 1`), versioned digital rate cards, detention free-time rules & SLA renewal alerts (`Ph 2`). | **Phase 1** (Rate Snapshots) / **Phase 2** (Versioned CLM) |
| **Quality Assurance** | `div_trust` + `div_warehouse`/`div_parking` | Partner hygiene/safety checklists, cold-chain calibration audits, CAPA tickets with verification expiry. | **Phase 2–3** |
| **Fraud & Risk Intelligence** | `core_exec` + `div_fleet` + `div_protection` *(Ph 3)* | Payee-of-Record BEC `48h` lock, vehicle/driver overlap lock, route/dwell anomaly prompts (`Ph 1`), plus sensor theft scoring (`Ph 3`). | **Phase 1** (BEC/Double-Booking) / **Phase 3** (`div_protection` Sensors) |
| **Business Continuity** | Platform SRE + `div_compliance` + `div_recovery` | ULIP manual `E2` release, off-escrow UTR track, abort/re-order rescue (`Ph 1`), dual-GSP & leg-split recovery (`Ph 2`), Edge barrier override (`Ph 3`). | **Phase 1** (Core) / **Phase 2–3** (Dual-GSP/Splits/Edge) |
| **Regulatory Intelligence** | `div_compliance` + `core_auth.feature_flags` | Effective-dated rule store (`GST 5%/18%`, `Rule 48(4)`, `Sec 393/397`, `flag_config_hash` remote toggles), license expiry alerts, Dual-GSP (`Ph 2`), `ICEGATE`/`DCSA` (`Ph 6`). | **Phase 1** (`GST`/`EWB`) / **Phase 2** (`GSP_B`) / **Phase 6** (`EXIM`) |
| **Customer Experience** | `div_trust` (`Ph 1` Escalations) · `div_drivercare` (`Ph 2` Desk) | Exception escalation queue, verified refund workflows (`Ph 1`), and multilingual Driver Assistance Desk (`Ph 2`). | **Phase 1** (Ops Escalation) / **Phase 2** (Driver Desk) |
| **Reconciliation** | `core_ledger` | 3-Way Freight Audit + Hourly 4-Way Reconciliation (Freight/Ledger/Bank-PA/Custody) + T+1 UTR/batch matching + dead-man alert (`> 4200s`). | **Phase 1** |
| **Data Governance** | `core_pii` + `div_compliance` + `div_trust` | DPDP Sec 5/6 audio-visual consent, `FORCE RLS`, separate `envelope_internal_margins`, `OPERATIONAL_ERASABLE` media+DEK shredding + `CGST_72M` retention. | **Phase 1** |
| **Service Level Intelligence** | `div_intel` + `div_control` | Deterministic pickup/delivery on-time metrics (`Ph 2` BI) + Ring-0/Ring-1 dock TAT & SLA scorecards (`Ph 3`). | **Phase 2** (BI Metrics) / **Phase 3** (YMS TAT) |

---

## 5. Offline-First Driver Mobile App & 6 Physical–Digital Operational Seams

1. **Seam 1 — Offline Dead-Zone Evidence Chain (`Phase 1`):** Mobile `expo-sqlite` WAL caches trips in `assignments_cache` and writes tamper-evident SHA-256 chain entries (`seq`, `prev_chain_hash`, `entry_hash`, `device_signature`) into `STRICT` `evidence_outbox`, blocking `DELETE` until authenticated HTTPS `server_receipt_id` returns.
2. **Seam 2 — Mode B Proxy Dispatcher & Broker Leg Relay (`Phase 1`):** App-less spot drivers run via carrier proxy dispatchers (`Mode B` web + SMS/OTP + telemetry webhook), surfaced clearly to shippers; `TO_shipper_3pl <-> TO_3pl_carrier` link solely via `handoff_ref` with per-leg `pdfkit` PDFs and masked phone numbers.
3. **Seam 3 — Zero-Login Consignee Browser-to-Driver Dock Handshake (`Phase 1`):** Read-only URLs (`/c/track/:roToken`) leak zero PII/rates; action links (`/c/pod/:actionToken`) verify a **6-digit HMAC Dock PIN** (`5`-attempt hard lock) or a Driver-hosted **Offline Challenge QR** co-signed into the outbox.
4. **Seam 4 — Statutory Regulatory Gate Interlock (`Phase 1`):** Pre-trip `T-4h` VAHAN/SARATHI checks and Gate-Out `EWB Part-B` verification block unauthorized `IN_TRANSIT` gate-out transitions (`P3`), rendering a **Red Legal Hold** in the driver UI while alerting online proxy dispatchers.
5. **Seam 5 — Dual-Ring Yard Perimeter & Inner Dock Clocks (`Phase 3`):** Ring-0 Outer Staging Buffers (`1–2 km`, `div_control`) freeze auto-no-show outside factory gates; Ring-1 Inner Dock Doors (`div_warehouse`) start contract detention free-time clocks.
6. **Seam 6 — Two-Pass Weighbridge & Hardware Sensor Edge (`Phase 3`):** Site industrial gateway bridges `RS-232/485` scale serial streams to a PoE Edge Compute Box running stability locks (`20 kg / 3s`), signing 4 camera keyframes + weight locally (`E4`), printing thermal ESC/POS slips, and supporting authenticated TOTP/badge supervisor `E2` overrides (`div_protection`).

---

## 6. Unit-Economics Guardrails (`P12`)

* **Strict Integer Contribution-Margin Floor:** Automated quotes MUST verify:
  `platform_fee_minor > estimated_cogs_minor` AND `estimated_cogs_minor * 100 <= (platform_fee_minor - estimated_cogs_minor) * 15` (capping variable Tech & Rail COGS at `<= 15%` of Net Contribution Margin).
* **Voice AI Cap (`Phase 2+`):** Live Voice AI escalation sessions are capped at `<= Rs 5/trip` and `<= 3%` of Net Contribution Margin (`target >= 90%` of driver trip interactions resolved by pictogram cards + PTT Opus Indic ASR without opening Live Gemini streams). Phase 1 uses visual pictogram cards + pre-bundled local audio clips (`Rs 0` ASR cost).
* **Progressive PA Sub-Merchant CPV:** Free/low-cost PAN + VAHAN checks run at carrier signup; paid PA Sub-Merchant CPV verification activates only prior to accepting `PA_ESCROW` awards (`OFF_ESCROW_UTR` avoids speculative onboarding spend).

---

## 7. Authoritative Domain & Regulatory Glossary

| Term / Acronym | Expansion & Operational Meaning in FleetMatch |
| :--- | :--- |
| **AA (Account Aggregator)** | RBI-licensed financial data fiduciary network for consented digital bank/UTR verification. |
| **AIS-140 / ANPR / NVR** | AIS-140 mandated vehicle GPS/SOS protocol (`Phase 2+`); Automatic Number Plate Recognition; Network Video Recorder (`Phase 3` Edge). |
| **ASR / PTT** | Automatic Speech Recognition (`Phase 2+` Indic voice); Push-to-Talk (`PTT`). |
| **ASN / DN** | Advance Shipping Notice (inbound manifest) / Delivery Note (outbound warehouse fulfillment). |
| **BEC** | Business Email Compromise — impersonation/bank-swap payment diversion attack countered by `48h` Payee-of-Record locks (`P4`). |
| **CAPA / CLM** | Corrective and Preventive Action (`Quality Assurance` Ph 2–3) / Contract Lifecycle Management (`div_freight` Ph 2). |
| **Category-1 / 2 / 3 OSS** | Permissive (`MIT`, `Apache-2.0`, `BSD-2/3-Clause`, `PostgreSQL`, `ISC`, `Unlicense`, `0BSD`), Copyleft reference (`AGPL`/`GPL`), Source-Available excluded (`BSL`/`FCL`/`TSL`/`SSPL`). |
| **CGST / GST / GSTIN / ITC / RCM / FCM** | Central Goods & Services Tax (`Sec 36` 72-mo retention); Goods & Services Tax; 15-char GST Identification Number; Input Tax Credit (`18%` full vs `5%` no/restricted); Reverse Charge Mechanism (buyer pays GST); Forward Charge Mechanism (carrier charges GST). |
| **DCSA (`eBL`, `PINT`, `T&T`) / EDIFACT / EXIM** | Digital Container Shipping Association Electronic Bill of Lading (`v3.0.3` + `PINT`) & Track & Trace (`v2.2`/`v3.0`); UN EDI (`IFTMIN`/`COPARN`/`CODECO`); Export–Import maritime logistics (`Phase 6`). |
| **DEK / DPDP** | Data Encryption Key (`AES-256-GCM`); India Digital Personal Data Protection Act, 2023 & Rules 2025. |
| **Dispatch Mode A / B / C** | `Mode A` (Driver Mobile App), `Mode B` (Proxy Web + SMS + Webhook), `Mode C` (`Phase 3` Edge YMS/Weighbridge). |
| **E0–E5 Evidence Grade / ePOD** | `E0` Unverified → `E1` Quarantined → `E2` Manual Override → `E3` Platform Verified → `E4` Hardware Sensor (`Ph 3+`) → `E5` Tripartite Electronic Proof of Delivery (`ePOD`). |
| **EPR / OS&D / RTI** | Extended Producer Responsibility (`Phase 5` waste); Over, Short & Damaged cargo claims; Returnable Transport Item / reusable pallet loop (`Phase 3`). |
| **ESC/POS** | Epson Standard Code for Point of Sale thermal weighbridge receipt printer protocol (`Phase 3`). |
| **`execution_graph`** | Collective canonical term for the non-monetary operational tables owned by `core_exec` (`trips`, `trip_participants`, `capacity_leases`, `evidence_records` in Phase 1; extended with `trip_legs`, `trip_milestones` in Phase 2+) sharing progress without exposing commercial rates or raw PII (`P7`). |
| **`FM-ID` (`FM-001`–`FM-048`)** | Unique feature identifier rows tracked in [features.csv](../roadmap/features.csv) mapping divisions, assurance systems, and intelligence modules to specs. |
| **FOIS / ICEGATE / NICDC LDB** | Indian Railways Freight Operations Information System; Indian Customs EDI Gateway; NICDC Logistics Data Bank (`27` port/ICD terminals, `Phase 6`). |
| **FTL / PTL / ODC / MHE / TAPA** | Full Truck Load / Part Truck Load / Over-Dimensional Cargo / Material Handling Equipment (forklifts/cranes) / Transported Asset Protection Association (`Phase 2–3`). |
| **GSP / IRP IRN / NIC EWB (`Part-A`/`Part-B`)** | GST Suvidha Provider (`GSP_A`/`GSP_B`); Invoice Registration Portal Invoice Reference Number (`> Rs 5 Cr AATO` taxable B2B service); National Informatics Centre E-Way Bill `v1.03` (`Part-A` invoice/goods, `Part-B` vehicle binding). |
| **GTA (`Rule 48(4)`)** | Goods Transport Agency exempt from IRP IRN generation under CGST `Rule 48(4)` / `Rule 54(3)`. |
| **HOS / TAT / YMS / OCPP** | Hours of Service (driving limits); Turnaround Time; Yard Management System; Open Charge Point Protocol (`1.6J`/`2.0.1` EV charging, `Phase 3`). |
| **KYB / PA_CPV / PA-CB (`ICA`/`ECA`) / TReDS** | Know Your Business; RBI Payment Aggregator Contact Point Verification KYC; Cross-Border PA (`Inward`/`Export Collection Account`); RBI Trade Receivables Discounting System (`Phase 4`). |
| **LR / PAN / TDS / UTR / Penny-Drop** | Lorry Receipt consignment note; Permanent Account Number; Tax Deducted at Source (`IT Act 2025 Sec 393/397`); Unique Transaction Reference interbank ID; Re-1 test deposit verifying bank ownership. |
| **MDP / VRP / TCE** | Markov Decision Process pricing (`Phase 5`); Vehicle Routing Problem; `ISO 14083` Transport Chain Element (`Phase 2` carbon accounting). |
| **RTO / `RTO_SRE` / NAPIX / ULIP (`VAHAN` / `SARATHI`) / RC** | Indian **Regional Transport Office** (`VAHAN` Vehicle Registration Certificate `RC` & fitness; `SARATHI` Driving License) accessed via India's **ULIP NAPIX** REST Gateway (distinguished from `RTO_SRE` Recovery Time Objective). |
| **Bata / No-Entry / Proxy Dispatcher / `quote_lock`** | Driver subsistence road allowance; municipal peak-hour commercial truck entry ban; carrier operator acting for `Mode B`/offline drivers; configurable `300s` (`max 600s`) rate reservation lock held on `S07`. |
