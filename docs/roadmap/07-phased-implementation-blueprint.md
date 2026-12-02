# FleetMatch — Phased Implementation Blueprint (Phases 1–6)

* **Version:** `1.2.0` | **Date:** `2026-11-30`
* **Governing Constitution:** [constitution.md](../../.specify/memory/constitution.md)
* **Feature Matrix:** [features.csv](./features.csv)

---

## 1. Problem Statement, Goals & Alternatives Considered

### 1.1 Problem Statement
Deploying all 20 logistics verticals simultaneously with distributed streaming brokers (`Kafka`), orchestration engines (`Temporal`), analytical stores (`ClickHouse`), and roadside/weighbridge hardware delays time-to-production and multiplies early integration defect surfaces.

### 1.2 Goals & Non-Goals
* **Goals:** Deliver a complete **Phase 1 Vertical Slice (`001-phase1-foundation`)** proving non-double-booking, commercial margin protection, compliance gating, offline driver continuity, and zero-drift tri-track settlement on `<= 3.0 GB` local Docker containers, then activate Phases 2–6 strictly on quantitative triggers (`Article III`).
* **Non-Goals:** Deploying Phase 2–6 infrastructure (`Temporal`, `Kafka`, `ClickHouse`, `Valhalla`, `Edge NVR`, `LiveKit`) or building runtime code prior to architectural convergence.

### 1.3 Alternatives Considered
* **Concurrent Big-Bang Build Across Phases 1–6:** Rejected due to hardware/insurer/ML coordination risk prior to core freight unit-economics validation (`P12`).
* **Leaving Phase 1 External Vendors Unpinned:** Rejected per Zero-Decision readiness; Phase 1 locks `Mappls Routes API`, `Razorpay Route`, `ULIP NAPIX + NIC EWB GSP_A`, `S3/MinIO`, `Better-Auth`, and `pdfkit`.

---

## 2. Layered Build Sequence & Quantitative Exit Gates

| Phase | Strategic Layer | Divisions & Assurance Capabilities Activated | Pinned Infrastructure & Libraries | Mandatory Phase Exit Gate |
| :---: | :--- | :--- | :--- | :--- |
| **1** | **Foundation — Core FTL, Compliance & Settlement** | `div_freight` (`transport_orders`, Quotes w/ `P12`, Carrier Offers, Tenders, `handoff_ref` Subcontracting, Envelopes, Internal Margins, Memos), `div_fleet` (`Sec 393(4)` `<=10`, Payee `48h` Lock), `core_exec` + `telemetry` (`Trips`, Leases, `Mode A/B` Driver App w/ visual cards, Consignee SSR ePOD, Abort/Re-Order Rescue, Monthly Telemetry), `div_compliance` (`T-4h` ULIP, `NIC EWB GSP_A` + Red Legal Hold, `GST 5%/18%`, `Rule 48(4)`, `IT Act 2025`), `div_trust` + `core_pii` (Creds, DPDP Consent & DEK/S3 Shredding, `E1` Quarantine), `core_ledger` (PG17 ACID Ledger, Tri-Track RBI Custody, 3-Way Audit, Holdback Disputes, Hourly 4-Way Recon). | `apps/api` (`Fastify 5`, `Node.js 24 LTS`, `Better-Auth`, `pg-boss 10` polling), `apps/web` (`Next.js 15`), `apps/mobile-driver` (`Expo SDK 52` + `expo-sqlite` WAL), `postgis/postgis:17-3.5-alpine`, `edoburu/pgbouncer:v1.23.1-p1`, `minio/minio:RELEASE.2025-02-18T16-25-55Z`, `Mappls Routes API`, `Razorpay Route`, `ULIP NAPIX + NIC EWB GSP_A`, `packages/reports` (`pdfkit`). | 100% CI gates green: `FORCE RLS` catalog audit (`NOT relispartition`), Cross-Role Margin Canary (`0` leaks), SBOM License Gate (`0` AGPL/GPL/BSL/TSL/FCL), Tax Golden Vectors, `node:sqlite` `BEFORE DELETE` tests, OpenAPI `redocly lint`, `1,000`-req `200`-VU `k6` CAS chaos (`0` overlaps), Hourly 4-Way Recon (`0` drift). |
| **2** | **Driver Ecosystem, Voice AI, Recovery Splits & Carbon** | `div_food`, `div_parking`, `div_roadside`, `div_energy` (Fuel), `div_commerce` (Spares), `div_drivercare` (Family Connect, Expense/Income, Desk, PTT Opus Indic ASR Voice AI `<= Rs 5/trip`), `div_freight` (Versioned CLM), `div_recovery` (Manual `Leg 1A/1B` Splits), `div_compliance` (Dual-GSP `GSP_B` + DigiLocker OCR `E2`), `div_trust` (Quality Audits & SLA Appeals), `div_intel` (**2 engines:** Carbon `ISO 14083` + Internal BI). | Promote `LiveKit Agents` (`Apache-2.0`), `Gotenberg` (`MIT`), `Traccar` (`Apache-2.0`), `ClickHouse` (`Apache-2.0`), `NATS JetStream` (`Apache-2.0`), `Temporal` (`MIT` on threshold), `Cedar` (`Apache-2.0` on threshold). | Dual-GSP failover verified; PTT Voice AI cap (`<= Rs 5/trip`, `<= 3%` margin) proven; `Leg 1A/1B` isolated settlement verified; `<= 15%` trip COGS cap maintained. |
| **3** | **Industrial YMS, Weighbridges, Warehouses & EV Edge** | `div_control` (Ring-0 Outer YMS Buffer `1–2 km`), `div_warehouse` (Ring-1 Dock Doors, ASN/DN WMS), `div_container` (Domestic Trailer/Container Rentals), `div_labour` (Crews/MHE), `div_protection` (`Mode C` **Weighbridge Edge**, Pre/Post Inspections, OS&D Theft Alerts), `div_energy` (**EV OCPP 1.6J/2.0.1** `CitrineOS`), `div_reverse` (Returns & Reusable Pallet/RTI Loops), `div_recovery` (Auto Rescue), `div_trust` (QA phase-3 continuation). | Add `VerneMQ` MQTT (`Apache-2.0`), `Apache Kafka` (`Apache-2.0` if `> 5k msg/s`), Edge NVR/ANPR gateways, `CitrineOS` (`Apache-2.0`). | Weighbridge stability lock (`20 kg / 3s`) & local TOTP/badge override verified; `0` YMS Ring-0 false no-shows. |
| **4** | **Financial Services, Insurance & Vehicle Lifecycle** | `div_finance` (Factoring/`TReDS`, Vehicle Finance referrals), `div_protection` (Embedded Cargo Insurance Policy APIs, Full Claims & Salvage Auctions), `div_fleet` & `div_commerce` (**Vehicle Lifecycle & Used Truck Resale**), `div_drivercare` (Certifications, Safety Training & Job Referrals). | Promote `Blnk` / `TigerBeetle` (`Apache-2.0` on PG lock threshold), `Hyperswitch` (`Apache-2.0` if `>= 3` PSPs), `Flagsmith` (`BSD-3-Clause`). | 14-day `Blnk`/PG shadow ledger `0` drift; automated insurer claim packet validation green. |
| **5** | **Network Intelligence, Optimization & Digital Twin** | `div_networkflow` (Full **VROOM/OR-Tools Backhaul Triangular Chaining**, `reservation_intents`, **H3** grid), `div_intel` (**Remaining 10 Modules:** Demand, Supply, MDP Rate Pricing, Cargo/Route Risk, Fleet Health `J1939`, Fuel, Warehouse Queue, Workload HOS + **`SimPy`/`ISOMORPH` Digital Twin**), `div_reverse` (EPR & Hazardous Waste Manifests). | Promote `Valhalla` (`MIT`), `Uber H3` (`Apache-2.0`), `VROOM` (`BSD-2`), `Google OR-Tools` (`Apache-2.0`), `Apache Iceberg`, `Apache Superset` / `Cube`, Quota-Bounded Python Twin Workers. | Digital Twin shadow replay beats baseline empty-mile % while passing `P12` floor; `<= 400ms` VRP solve budget met. |
| **6** | **National Multimodal & Global Expansion Packs** | **Multimodal Stitching** (`Road ↔ Rail FOIS ↔ Ocean DCSA ↔ Air ONE Record`), `div_container` (EXIM Free-Time/Demurrage `NICDC LDB`), `div_compliance` (`ICEGATE`, `DCSA eBL 3.0.3 + PINT`, `EDIFACT`), `div_finance` (**`PA-CB` `ICA`/`ECA`**), Regional Packs (EU `eFTI`/`e-CMR`, US `ELD/HOS`). | Regional Compliance Extension Adapters (`EU`, `US`, `MENA`), `DCSA` / `EDIFACT` / `PA-CB` gateways. | Zero core schema rewrites across INR/USD/EUR/BHD vectors; full EU/US/EXIM compliance suite passes. |

---

## 3. Master Architectural & Phase 1 Linkages

* **Governing Constitution:** [constitution.md](../../.specify/memory/constitution.md)
* **Master Architecture Docs (1–5):** [01 Domain Spec](../architecture/01-complete-business-domain-spec.md) · [02 Workflows & FSM](../architecture/02-master-operational-workflows.md) · [03 Data & Ports](../architecture/03-master-data-and-integration-spec.md) · [04 Risk & Compliance](../architecture/04-risk-safety-and-compliance-constitution.md) · [05 Global Scale & Twin](../architecture/05-global-scalability-and-expansion-spec.md)
* **Phase 1 UI & Build Specs:** [06 UI Screen Inventory](../architecture/06-phase1-ui-screen-inventory-and-flows.md) · [spec.md](../../specs/001-phase1-foundation/spec.md) · [plan.md](../../specs/001-phase1-foundation/plan.md) · [tasks.md](../../specs/001-phase1-foundation/tasks.md) · [data-model.sql](../../specs/001-phase1-foundation/data-model.sql) · [driver-outbox.sqlite.sql](../../specs/001-phase1-foundation/driver-outbox.sqlite.sql) · [openapi.yaml](../../specs/001-phase1-foundation/openapi.yaml)
