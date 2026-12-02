# FleetMatch Ω — Extreme Research Dossier (Verified Production Baseline)

**Date:** 2026-11-30
**Purpose:** Evidence-backed technical, regulatory, financial, hardware, and architectural baseline governing the FleetMatch Ω Master Blueprint. Every external constraint below was verified against primary statutory, standard, or vendor documentation.

---

## 1. Engineering Planning & Spec-Driven Frameworks Synthesized

| Framework / Source | Key Mechanism Adopted | Where It Applies in FleetMatch Ω | Verified Source |
| :--- | :--- | :--- | :--- |
| **Elephant–Goldfish Model (EGM)** | High-context Elephant drafts specifications; stateless zero-context Goldfish reviewers audit against `zoom-out`, `feature-spec`, `implementation-readiness`, and `heilmeier` standards until two clean rounds converge. | Brainstorming, drafting, 5-stage adversarial critique, resolution. | Installed plugin (`google/elephant-goldfish-model`) |
| **GitHub Spec-Kit** | Non-negotiable `.specify/memory/constitution.md` governing downstream `spec.md`, `plan.md`, `tasks.md`, and read-only cross-artifact consistency analysis. | Engineering Constitution + Phase 1–6 vertical-slice specs. | `github/spec-kit` |
| **BMAD Method** | "Winston Architect" cross-boundary filter: records shared decisions (`DEC-NNN`) whenever independent builders could pick incompatible approaches; Initiative → Epic → Story tree. | Cross-division contracts, ADR ledger (`DEC-001..N`), schema/money/auth invariants. | `bmad-code-org/BMAD-METHOD` |
| **Replica Pack** | Stable `S-ID` Screen Inventory (empty, loading, filled, error, offline, permission-denied, mobile states), `F-ID` User Flows with click budgets, `features.csv` matrix, SQL constraints first. | UI Screen Inventory, Consignee/Driver flows, parity tracking across 20 divisions. | Installed skills (`replica-recon`, `replica-architect`) |
| **REA (`morluto/rea`)** | Binary/runtime reverse-engineering MCP (`rea-agents`). | Excluded from greenfield core; reserved only if decoding proprietary weighbridge/OEM firmware later. | `morluto/rea` |

---

## 2. Production Logistics Marketplace & Control Tower Benchmarks

1. **Dynamic Pricing as a Finite-Horizon MDP (Uber Freight)**
   - Spot freight is a perishable inventory problem: uncovered loads incur escalating ops cost and penalty risk as pickup approaches.
   - Uber Freight models carrier pricing as a **Controlled Markov Decision Process (MDP)** over lead time $t$, market state $S$, and booking probability $P(\text{book} \mid p, S)$.
   - *Design implication:* `NetworkFlow Ω` and `Market Rate Intelligence Ω` treat carrier quotes as time-decaying state policies with enforced margin floors, never static distance $\times$ rate lookups.
2. **SKU-Level Control Tower & Document Pre-Clearance (Flexport)**
   - Control Tower unifies booking, PO/SKU visibility, carrier scorecards, and document pre-clearance before arrival to prevent demurrage, backed by immutable action logs.
3. **Marketplace Liquidity & Lakehouse Evolution (BlackBuck & Porter)**
   - BlackBuck scaled beyond 1M users across 100+ microservices and migrated analytics from Presto-over-OLTP-read-replicas to streaming Parquet data lakes (90% compression, 10x query speedup, 50% cost cut).
   - *Design implication:* Keep transactional domains in a **Modular Monolith** early, and stream domain events from a **Transactional Outbox → Kafka/NATS → ClickHouse/Iceberg** from Day 1 so BI and ML never query OLTP replicas.
   - Porter proved return-load liquidity cuts deadhead buffers in spot rates—requiring **triangular/backhaul trip chaining** as a core matching primitive.

---

## 3. Open Logistics Data Standards & Regulatory Mandates (2025–2026 Verified)

### 3.1 Canonical Logistics Standards
* **OpenTripModel (OTM5 v5.9, Oct 2, 2026):** REST/JSON model separating static entities (`Vehicle`, `Route`, `Sensor`, `Location`, `Actor`, `Consignment`, `Trip`, `Goods`, `TransportOrder`, `Document`, `Constraint`) from dynamic `Action` and `Event` streams. v5.9 adds `weigh` actions, `weighEvent`, `cargoHandler`, `freightForwarder`, `emissionClasses`, and `externalIdentifiers`.
* **DCSA Standards (Modular Version Pinning):**
  * **eBL v3.0.3 (April 2026) + PINT:** Async eBL issuance (`/v3/ebl-issuance-requests` & `/v3/ebl-issuance-responses`), Shipping Instructions (`SI`), Transport Document (`TD`), `ISO 6709` coordinates, nested DG inner packagings, and PINT cross-platform interoperability.
  * **Track & Trace v2.2 vs v3.0 Beta + Reefer/IoT Events:** Reefer Events (`1.0 Beta 1`) and IoT Events (`1.0 Beta 1`) belong to **DCSA Track & Trace v3.0 Beta** (not v2.2). Phase 5–6 EXIM/port adapters must also retain **EDIFACT (`IFTMIN`/`COPARN`/`CODECO`)** and **NICDC LDB** fallbacks because Indian ICDs/CFS yards do not uniformly speak DCSA v3.
* **GS1 EPCIS 2.0 & CBV 2.0:** Item/case/pallet/container aggregation events, cold-chain sensor series, and returnable packaging traceability.
* **Beckn Protocol / ONDC Logistics:** Server-to-server `search`/`select`/`init`/`confirm`/`track`/`status`, plus mandatory **IGM (Issue & Grievance Management)** and **RSF (Reconciliation & Settlement Framework)** APIs for ONDC Logistics interoperability.
* **ISO 14083:2023 & GLEC Framework v3.1/v3.2 (2024–2025):** Quantifies GHG across Transport Chain Elements (TCEs) via Transport Operation Categories (TOCs) and Hub Operation Categories (HOCs) using WTT + TTW = WTW emission intensity factors.

### 3.2 India Regulatory & Sovereign Digital Infrastructure
* **ULIP (Unified Logistics Interface Platform):** 106+ APIs across 33 systems (`VAHAN`, `SARATHI`, `IHMCL FASTag` & Toll Tariffs, `E-Challan`, `PESO`, `DGFT`, `FOIS` rail, `ICEGATE` customs, `NICDC LDB` 27 terminals, `EV Yatra`, `CWC` warehouses, `PM GatiShakti`, `Black Spot`, `No-Entry`).
  * *Privacy/Availability Constraint:* Private logistics platforms are Data Fiduciaries bound by **DPDP Act 2023 Sections 5 & 6** (itemized notice + verifiable consent + Consent Manager readiness by Nov 2026 / full enforcement May 13, 2027, 72-hour breach reporting)—*not* law-enforcement Section 7/17 exemptions. ULIP enforces IP allowlisting, PII masking, and suffers periodic state RTO timeouts; `ComplianceDocAdapter` must cache TTL-bounded verification states and degrade gracefully to DigiLocker/OCR `E2` review.
* **NIC GST E-Way Bill (`v1.03`) & GSTN July 30, 2026 Hold:**
  * Supports `Generate EWB`, `Update Part B`, `Consolidate EWB`, `Extend Validity`, and transporter-assigned retrieval.
  * **Verified Regulatory Alert:** GSTN's **July 29–30, 2026 advisory** placed the August 1, 2026 mandatory `Ship-To GSTIN` (`5002`/`2323`/`2325`/`3039`) and Voluntary EWB Closure rules **on hold until further notice** (marking the May 22, 2026 enhancements `(Withdrawn)`). These validations MUST sit behind a remote feature flag (OFF by default until re-notified) and use **dual redundant GSPs** with dead-zone Part-B grace state queues.
* **56th GST Council GTA Rules (Effective Sept 22, 2025) & e-Invoice Exemptions:**
  * GTA road goods transport tax options: **5% without ITC (RCM or FCM)** OR **18% with full ITC** (increased from 12% on Sept 22, 2025).
  * Multimodal domestic goods transport: **5% with restricted ITC** (input transport capped at 5%) when no air leg is used; **18% with full ITC** if any leg is air.
  * **GTA e-Invoice Exemption (`Rule 48(4)` / `Rule 54(3)`):** GTAs supplying road freight are **exempt from generating IRP e-Invoice IRNs** regardless of turnover (they must emit compliant consignment note fields + exemption declaration). FleetMatch's *own* platform commission/SaaS invoices (>Rs 5 Cr) *do* require IRP IRN, plus Jan 2027 RCM self-invoicing readiness. CGST Section 36 mandates **72-month invoice retention** (surviving DPDP user erasure via PII anonymization).
* **Income-tax Act, 2025 Section 393 (Effective April 1, 2026):**
  * Replaced 1961 Act `194C`/`194O` with **Section 393**: `393(1) Table Sl. No. 6(i)` (1% individual/HUF, 2% others above Rs 30k single / Rs 1L annual), `Sl. No. 8(v)` (e-commerce operator rules), **`393(4) Table Sl. No. 8` (0% TDS for contractors owning $\le 10$ goods carriages submitting PAN + declaration)**, and `397(2)` (**20% non-PAN override**).
* **RBI Master Directions on Payment Aggregators (Sept 15, 2025) & PSS Act Sec 23A:**
  * Unified `PA-O`, `PA-P`, and `PA-CB` (`ICA`/`ECA` accounts). Only **RBI-authorized PA Escrow Accounts** carry Section 23A bankruptcy isolation; the 2025 Directions **prohibit collecting for un-onboarded sellers**, **deleted** arbitrary merchant-directed third-party escrow payouts, and **ban Cash-on-Delivery** inside escrow.
  * *Architectural Mandate:* Every carrier/vendor receiving automated PA escrow splits must clear **PA Sub-Merchant KYC/CPV** upfront (otherwise route the trip to the off-escrow direct-invoice/UTR settlement track), and Cash/To-Pay/Fuel advances run on an explicitly segregated non-escrow reimbursement sub-ledger.

---

## 4. Fintech Ledger, Reconciliation & Fraud Controls

* **Ledger Architecture:** Choose **Blnk (`Apache-2.0`)** or a **PostgreSQL 17 serializable integer-minor-unit sub-ledger** sharing the transactional outbox DB (avoiding Formance `HASH_LOGS=SYNC` global PG advisory-lock serialization and Enterprise-gated Flows/Reconciliation). Shard hot platform fee accounts (`@platform:commission:<shard_0..15>`) to eliminate row-lock contention during batch payouts.
* **3-Way Freight Audit & Charge Corrections:** Match (1) Rate Card + Contract Rules, (2) Physical Execution Evidence (`weighEvent`, YMS/geofence detention, `E4/E5` ePOD), and (3) Tax Invoice (`GTA` vs `IRN`). Never mutate posted settlements—post **differential Debit/Credit Memos** with separation-of-duties approval.
* **Continuous Escrow-vs-Ledger Invariant:** Run automated hourly + T+1 bank-file reconciliation asserting `PA_Escrow_Balance >= Sum(@escrow:trips:*:held + @carrier:*:payout_pending)` with P1 alerting on any penny drift.
* **Anti-Fraud & BEC Defense:** Gate pickup with driver selfie/DL + VAHAN + OTP/QR; correlate route deviation + unplanned dwell + door/light sensors; enforce a **Payee-of-Record Lock** (cooling-off + out-of-band check on payout bank changes); verify ePODs cryptographically rather than trusting mutable third-party PDFs.

---

## 5. Physical–Digital Edge, Telemetry, YMS, Weighbridge & Offline Sync

* **Telemetry & TimescaleDB/PG17 Pitfall:** Use **Traccar (`Apache-2.0`, 200+ protocols incl. AIS-140 port 5179)** + **Vernemq/Mosquitto + Kafka (`Apache-2.0`)** + **Redis** latest-position + **PostgreSQL 17 declarative daily partitions** + **ClickHouse (`Apache-2.0`)** analytical store. Support both direct TCP and vendor SaaS relay webhooks for vendor-locked AIS-140 hardware. *(Avoid enabling RLS on compressed TimescaleDB hypertables—Timescale rejects `ALTER TABLE ... ENABLE ROW LEVEL SECURITY` on compressed hypertables—and always declare `WITH (security_invoker = true)` on any tenant views).*
* **Weighbridge Edge Split:** Actual **Teltonika TRB246** hardware has a 580 MHz MIPS CPU, **16 MB RAM**, 128 MB storage, and **1x 10/100 Mbps Ethernet port**. Split site hardware cleanly into: (1) **TRB246/Industrial LTE Router** (dual-SIM failover + RS-232/485 indicator bridge + barrier relay I/O) + (2) **Industrial PoE Switch + Edge NVR/ANPR Compute Box** (4 IP cameras, local SSD ring buffer, SHA-256 frame+weight snapshot signing), plus a supervisor `E2/E3` override workflow.
* **YMS & EV Chargers:** Distinguish Gatehouse (entry authorization) from YMS (dock slot scheduling, auto-no-show, deterministic detention clocks), and abstract yard EV chargers behind a CPMS adapter supporting **OCPP 1.6J and OCPP 2.0.1** (`CitrineOS`, `Apache-2.0`) plus **EV Yatra** APIs.
* **Offline Driver App & Quarantine:** PowerSync's default synced tables are **SQLite views** (no `STRICT` or `BEFORE DELETE` triggers), and PowerSync resets delete synced raw tables. Split local mobile SQLite into:
  1. **PowerSync Managed/Raw Operational Cache** (dispatches, routes, tasks), and
  2. **Unmanaged Append-Only `STRICT` Evidence Outbox** (`BEFORE DELETE` abort trigger unlocked only by signed server ACK, monotonic sequence counter, hardware-backed device signature over GPS/UTC/SHA-256, pinned media files). If a corrupted device chain arrives on the server, route it to an **Evidence Quarantine Queue (`E1`)** instead of returning HTTP 400 and wedging the driver's outbox.

---

## 6. Routing, Spatial Optimization, Voice AI & Multi-Tenant Security

* **Maps & Truck Routing:** Self-host **MapLibre GL + Protomaps PMTiles + Photon geocoding + Valhalla** (`MIT`, per-request `height`/`width`/`length`/`weight`/`axle_load`/`hazmat` costing), augmented with **ULIP Black Spot & No-Entry** overlays and chunked `/sources_to_targets` matrix wrappers (handling `442 No path` fallbacks). Pair with **Uber H3** + **VROOM (`BSD-2-Clause`) / OR-Tools (`Apache-2.0`)** for triangular backhaul chaining and **SimPy/ISOMORPH (`MIT`)** for Digital Twin Ω.
* **Voice AI Proxy:** Official **Gemini Live API** audio requires uncompressed `16 kHz` (`256 kbps`) input and `24 kHz` (`384 kbps`) output PCM—unsuitable directly over 2G/3G highways. Mobile clients stream **16–24 kbps Opus** to a **LiveKit Agents (`Apache-2.0`) / Pipecat (`BSD-2-Clause`)** proxy performing Opus↔PCM transcoding, falling back to **Sarvam/Bhashini REST/IVR** + offline cards in dead zones.
* **Multi-Tenant Isolation & Workflow Bounds:**
  * Separate shared **`execution_graph`** tables from tenant-owned **`commercial_envelopes`** (RLS protects rows, not columns—preventing shippers/sub-brokers from seeing upstream rates). Enforce `prepare: false` under PgBouncer transaction pooling with fail-closed `withTenantContext` wrappers and **OPA/Cedar** ABAC policies.
  * Decompose **Temporal (`MIT`)** executions into bounded sub-workflows (*Tender Cascade*, *Trip Execution* calling **`Continue-As-New` every 1,000 events** with zero raw GPS signals, and *Settlement Saga*) to stay far clear of Temporal's **51,200-event / 50 MB hard termination limit**.
  * Propagate W3C `traceparent` + `(trip_id, command_id, idempotency_key)` across mobile outbox, API, PG Outbox, Kafka, Temporal, Python compute, Blnk, and SigNoz/OTel.
