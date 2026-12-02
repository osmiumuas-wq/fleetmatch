# FleetMatch — Global Scalability, Multimodal & Digital Twin Specification

* **Document Role:** Constitutional Document 5 of 5 ([Constitutional Master Index](../../concepts_brief.md#3-canonical-reference-links))
* **Version:** `1.2.0` | **Date:** `2026-11-30`
* **Governing Constitution:** [constitution.md](../../.specify/memory/constitution.md)

---

## 1. Problem Statement, Goals, Alternatives & Limits

### 1.1 Problem Statement
Launching Phase 1 with hardcoded country-specific columns (`PAN`/`GSTIN` fields on operational tables, float rupees, local timestamps) or running analytics on PostgreSQL replicas triggers destructive schema rewrites on global expansion and degrades dispatch transaction latency.

### 1.2 Goals & Non-Goals
* **Goals:** Embed region-neutral money/time/identity primitives from Phase 1 (`DEC-003`), define zero-downtime Phase 2–5 cutover gates (`Article III`), and isolate BI/ML (`div_intel`, `Phases 2 & 5`) and multimodal EXIM (`Phase 6`) without violating `P7` confidentiality.
* **Non-Goals:** Deploying `ClickHouse`, `Valhalla`, `VROOM`, `SimPy`, `DCSA`, or non-India regional packs inside Phase 1 builds.

### 1.3 Alternatives Considered & Operational Limits
* **`TimescaleDB` Compressed Hypertables Over Native PG17 Partitioning:** Rejected due to restrictive `TSL` compression licensing (`DEC-015`) and inability to enforce PostgreSQL RLS on compressed chunks. Native PG17 monthly partitions (`BRIN`, `FORCE RLS`) + Phase 2 `ClickHouse` (`Apache-2.0`) avoid both constraints.
* **Querying PG17 Read Replicas for BI & MDP Pricing:** Rejected because long scans hold MVCC snapshots open and risk exposing `envelope_internal_margins` (`P7`).
* **Operational Limits:** Digital Twin simulations (`Phase 5`) run inside quota-capped worker pools (`max 2 vCPU / 2 GB RAM / 120s timeout per job`) strictly over analytics snapshots with zero OLTP DB connections.

---

## 2. Region-Neutral Core & Regional Workflow Extension Packs (`DEC-003`)

1. **Frozen Phase 1 Primitives:** `(amount_minor BIGINT, currency_code CHAR(3), minor_unit_exponent SMALLINT)` supporting INR (`2`), USD (`2`), JPY (`0`), BHD (`3`), and Phase 6 FX `PA-CB`; UTC `TIMESTAMPTZ` + `iana_timezone`; `(jurisdiction_code CHAR(2), identifier_type, subject_pseudonym_id)`.
2. **Country Packs:**
   * **`IN` Pack (`Phase 1`):** `ULIP` (`VAHAN`/`SARATHI`), `NIC EWB v1.03`, `GST 5%/18%` & `Rule 48(4)`, `IT Act 2025 Sec 393/397`, `RBI PA Escrow` vs `OFF_ESCROW_UTR`, `DPDP Act 2023`.
   * **`EU` / `US` / `MENA` Packs (`Phase 6`):** **EU `eFTI` / `e-CMR` + GDPR + SEPA/Adyen**, **US `FMCSA ELD/HOS` + `IFTA` + Stripe Connect**, and **Cross-Border `PA-CB` (`ICA`/`ECA`)**.

---

## 3. Phase 2–5 Infrastructure Promotion Cutover Runbooks (`Article III`)

| Component Promotion | Quantitative Trigger | Zero-Downtime Parity Gate | Live Cutover Sequence |
| :--- | :--- | :--- | :--- |
| **`core_ledger` → `Blnk` / `TigerBeetle`** | Write `p99 > 40 ms` or serialization retry `> 1%` | Dual-write outbox shadow parity across 14 days asserting `0` drift on hourly 4-way checks. | New `DRAFT` orders route to external ledger; in-flight PG trips drain naturally to `SETTLED`. |
| **PG FSM + `pg-boss` → `Temporal` (`MIT`)** | `> 5` saga compensations or `> 10k` timed jobs | Isolated Temporal PG cluster (`numHistoryShards >= 4096`) + green CI `ReplayTest`. | Route new trips to bounded workflows (`Continue-As-New <= 1,000` events); drain active `pg-boss` jobs. |
| **`domain_outbox` → `NATS` → `Kafka`** | `> 500 msg/s` (`NATS`) / `> 5,000 msg/s` (`Kafka`) | `EventEnvelope` schema parity + idempotent downstream sinks (`ClickHouse ReplacingMergeTree`). | Dual-publish from outbox → migrate read consumers → drain lag to `0` → retire PG pollers. |
| **`Mappls` → `Valhalla` + `H3` + `VROOM`** | Multi-stop VRP (`Ph 5`) or Maps spend > Valhalla TCO | Shadow runs pass `maxweight` bridge, `maxheight` tunnel, and HTTP `442` fallback tests. | Bake `<= 12` static truck profiles + ULIP No-Entry tiles; serve `H3`+Redis OD cache (`> 95%` hit rate, `< 400ms` VROOM budget); `< 5%` cache misses fall back to direct route distance + road-speed heuristic. |

---

## 4. Multimodal Intermodal Orchestration (`Phase 5–6`)

1. **Leg Stitching:** Chained `trip_legs` stitch **Road ↔ Rail (`FOIS`) ↔ Ocean (`DCSA`) ↔ Air (`IATA ONE Record`)** via `handoff_ref` and `GS1 EPCIS 2.0` aggregation.
2. **EXIM Adapters (`div_container` + `div_compliance`):** `NICDC LDB`, `ICEGATE`, `DCSA eBL v3.0.3 + PINT`, `DCSA T&T v2.2` (isolating `T&T v3.0 Beta` / `Reefer 1.0 Beta 1` behind adapters), `EDIFACT` (`IFTMIN`/`COPARN`/`CODECO`) fallbacks, and automated free-time/demurrage clocks.
3. **Multimodal GST (`IN`):** `5%` restricted-ITC (non-air) vs `18%` full-ITC (any air leg).

---

## 5. `div_intel` 12 Intelligence Modules & `P7` Isolation (`Phases 2 & 5`)

### 5.1 Confidentiality Boundary Across Analytics Streams (`P7`)
* **Dataset A (Participant-Safe Telemetry & Carbon Lake):** Receives strictly anonymized operational telemetry (`core_auth.domain_outbox`, `telemetry_pings`, zero freight rates, zero raw PII) powering Shipper/Carrier `ISO 14083 / GLEC` emissions and SLA dashboards.
* **Dataset B (Restricted Internal Billing & Pricing Lake):** Direct service-to-service encrypted sync from `div_freight` into an internal-only `ClickHouse` schema accessible solely to FleetMatch Finance (`Corridor BI`, `Ph 2`) and Pricing (`Market Rate MDP`, `Ph 5`) batch jobs—never exposed on external BI or shared exports.

### 5.2 Complete 12 Intelligence Modules (`div_intel`: `2` in Phase 2 + `10` in Phase 5)
* **Phase 2 (2):** (1) **Carbon Intelligence** (`ISO 14083:2023` / `GLEC v3.1/v3.2` WTW = WTT + TTW across Transport Chain Elements), (2) **Business Intelligence** (internal corridor contribution-margin & SLA scorecards).
* **Phase 5 (10):** (3) **Demand Forecasting**, (4) **Supply Forecasting**, (5) **Market Rate Intelligence** (MDP policy feeding `div_networkflow`), (6) **Cargo Risk Intelligence** (ADR 2025 DG + pilferage scoring), (7) **Route Risk Intelligence** (ULIP Black Spots + safe stops), (8) **Fleet Health Intelligence** (`OBD-II` / `J1939 CAN` maintenance), (9) **Fuel Intelligence** (fuel vs FASTag/odometer anomalies), (10) **Warehouse Intelligence** (dock queue TAT forecasting), (11) **Driver Workload Intelligence** (HOS fatigue compliance), and (12) **Network Simulation / Digital Twin** (`SimPy` + `NetworkX` discrete-event simulator stamped with `(rng_seed, graph_snapshot_id, model_version)`, validated via shadow empty-mile % replay prior to live VRP rollout).
