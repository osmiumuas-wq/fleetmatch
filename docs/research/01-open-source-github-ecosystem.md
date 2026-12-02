# FleetMatch Ω — Open-Source GitHub Ecosystem Matrix (Verified)

**Date:** 2026-11-30
**Verification Method:** Directly queried via `gh repo view`, `gh search repos`, and GitHub `LICENSE` file inspection (`osmiumuas-wq`). Star counts and licenses reflect snapshots verified on 2026-11-30.

---

## 1. License Governance Rule (`DEC-OSS-01`)

FleetMatch Ω separates open-source assets into three strict adoption tiers to prevent copyleft (`AGPLv3`/`GPLv3`) or source-available (`BSL 1.1`/`FCL 1.0`/`TSL`) licensing from infecting proprietary commercial modules:

1. **Tier 1 — Core Embedded / Forkable (`MIT`, `Apache-2.0`, `BSD-2/3-Clause`):** Safe for direct runtime embedding, modification, and commercial redistribution.
2. **Tier 2 — Isolated Reference / Optional Sidecar (`AGPL-3.0`, `GPL-3.0`):** Never linked or copied into core services; used strictly as domain reference studies or run strictly behind isolated network boundaries only if compliance sign-off exists.
3. **Tier 3 — Source-Available Caution (`BSL 1.1`, `FCL 1.0`, `TSL`):** Avoided in core multi-tenant platform dependencies; permissive Tier-1 equivalents selected by default.

---

## 2. Verified Permissive Open-Source Stack by FleetMatch Ω Capability

| FleetMatch Ω Domain / Plane | Selected / Recommended OSS Repo | License (Verified) | Stars | Primary Lang | Role & Architectural Reason |
| :--- | :--- | :--- | :---: | :--- | :--- |
| **Workflow & Saga Orchestration** | [`temporalio/temporal`](https://github.com/temporalio/temporal) | MIT | 24,774 | Go | Durable execution for Tenders, Trip Lifecycles (`Continue-As-New` < 1k events), Settlement Sagas. Replaces BSL `restate`. |
| **Double-Entry Sub-Ledger** | [`blnkfinance/blnk`](https://github.com/blnkfinance/blnk) | Apache-2.0 | 607 | Go | Native double-entry, integer precision, first-class `inflight` escrow holds (`commit`/`void`), reconciliation & identity tokenization. |
| **High-Throughput Ledger Reference** | [`tigerbeetle/tigerbeetle`](https://github.com/tigerbeetle/tigerbeetle) | Apache-2.0 | 17,520 | Zig | Optional Phase 5–6 hot-path settlement engine (>1M TPS) if ledger throughput outgrows PostgreSQL/Blnk. |
| **Multi-PSP Payment Orchestration** | [`juspay/hyperswitch`](https://github.com/juspay/hyperswitch) | Apache-2.0 | 45,942 | Rust | Multi-PSP routing, retries, tokenization, and payment/payout reconciliation across UPI/PA/cards/cross-border rails. |
| **GPS / AIS-140 Telematics Gateway** | [`traccar/traccar`](https://github.com/traccar/traccar) | Apache-2.0 | 8,213 | Java | Netty protocol engine decoding 200+ hardware GPS protocols (incl. AIS-140 port 5179) out of the box. |
| **MQTT Edge Broker** | [`vernemq/vernemq`](https://github.com/vernemq/vernemq) | Apache-2.0 | 3,665 | Erlang | Clustered MQTT broker for weighbridges, reefers, e-locks, and IoT sensors. Replaces BSL `emqx`. |
| **Event Streaming Backbone** | [`apache/kafka`](https://github.com/apache/kafka) / [`nats-io/nats-server`](https://github.com/nats-io/nats-server) | Apache-2.0 | 34,394 / 21,242 | Java / Go | Outbox CDC & telemetry backbone (`NATS JetStream` for low-footprint Phase 1–2; `Kafka` for high-volume Phase 3+). Replaces BSL `redpanda`. |
| **Time-Series & Lakehouse Analytics** | [`ClickHouse/ClickHouse`](https://github.com/ClickHouse/ClickHouse) + [`apache/iceberg`](https://github.com/apache/iceberg) + [`duckdb/duckdb`](https://github.com/duckdb/duckdb) | Apache-2.0 / MIT | 51,253 / 9,461 / 43,508 | C++ / Java / C++ | High-compression telemetry history, fraud feature aggregates, BI, and Digital Twin replay without Timescale `TSL` compression limits. |
| **Truck & Hazmat Routing** | [`valhalla/valhalla`](https://github.com/valhalla/valhalla) | MIT | 6,503 | C++ | Dynamic per-request truck costing (`height`, `weight`, `axle_load`, `hazmat`, traffic tiles, isochrones). |
| **VRP & Backhaul Solvers** | [`VROOM-Project/vroom`](https://github.com/VROOM-Project/vroom) + [`google/or-tools`](https://github.com/google/or-tools) + [`TimefoldAI/timefold-solver`](https://github.com/TimefoldAI/timefold-solver) | BSD-2 / Apache-2.0 | 1,929 / 14,475 / 1,887 | C++ / Java | Millisecond `PDPTW`/`MDHVRPTW` routing (`VROOM`), batch triangular backhaul & fleet scheduling (`OR-Tools`/`Timefold`). |
| **Spatial Grid & Maps Stack** | [`uber/h3`](https://github.com/uber/h3) + [`maplibre/maplibre-gl-js`](https://github.com/maplibre/maplibre-gl-js) + [`protomaps/PMTiles`](https://github.com/protomaps/PMTiles) + [`komoot/photon`](https://github.com/komoot/photon) | Apache-2.0 / BSD-3 | 6,774 / 12,214 / 3,294 / 3,225 | C / TS / Java | Self-hosted hexagonal indexing, vector maps, serverless map tiles, and OSM geocoding with zero per-load map fees. |
| **Auth, RBAC, ABAC & ReBAC** | [`better-auth/better-auth`](https://github.com/better-auth/better-auth) / [`keycloak/keycloak`](https://github.com/keycloak/keycloak) + [`open-policy-agent/opa`](https://github.com/open-policy-agent/opa) + [`cedar-policy/cedar`](https://github.com/cedar-policy/cedar) + [`ory/keto`](https://github.com/ory/keto) | MIT / Apache-2.0 | 30,932 / 38,133 / 12,551 / 1,911 / 5,423 | TS / Java / Go / Rust | Multi-tenant org auth + declarative policy engine (`OPA`/`Cedar`) + Zanzibar relationship graph (`Keto`) for shipment sharing. |
| **Offline-First Sync** | [`powersync-ja/powersync-service`](https://github.com/powersync-ja/powersync-service) / [`neondatabase/electric`](https://github.com/neondatabase/electric) | Apache-2.0 | 410 / 10,442 | TypeScript | Postgres↔SQLite partial replication for driver operational state (paired with custom unmanaged `STRICT` Evidence Outbox). |
| **Multilingual Voice AI Gateway** | [`livekit/agents`](https://github.com/livekit/agents) / [`pipecat-ai/pipecat`](https://github.com/pipecat-ai/pipecat) | Apache-2.0 / BSD-2 | 15,412 / 17,528 | Python | Low-bandwidth Opus↔PCM streaming proxy bridging mobile drivers to Gemini Live / Bhashini / Sarvam. |
| **EV Yard Charging (OCPP 2.0.1)** | [`citrineos/citrineos-core`](https://github.com/citrineos/citrineos-core) | Apache-2.0 | 312 | TypeScript | Enterprise OCPP 2.0.1 CSMS for Division 10 (EV charging) & yard charging. Replaces GPLv3 `steve`. |
| **Food & Spare-Parts Commerce** | [`medusajs/medusa`](https://github.com/medusajs/medusa) | MIT (core) | 37,513 | TypeScript | Headless multi-vendor commerce engine for Division 8 (Food/Essentials) and Division 13 (Spare Parts/Tools). |
| **Warehouse & Cross-Dock (WMS)** | [`GreaterWMS/GreaterWMS`](https://github.com/GreaterWMS/GreaterWMS) / [`openwms/org.openwms`](https://github.com/openwms/org.openwms) | Apache-2.0 | 4,472 / 769 | Python / Java | ASN/DN/batch/3PL multi-tenant warehouse patterns for Division 6. |
| **BI, Semantic Metrics & Docs** | [`apache/superset`](https://github.com/apache/superset) + [`cube-js/cube`](https://github.com/cube-js/cube) + [`gotenberg/gotenberg`](https://github.com/gotenberg/gotenberg) + [`scalar/scalar`](https://github.com/scalar/scalar) | Apache-2.0 / MIT | 75,748 / 21,316 / 13,681 / 16,477 | Python / Rust / Go / TS | Embedded BI, semantic KPIs, immutable PDF generation (LR/ePOD/Weighment Slips), and Developer Portal OpenAPI docs. |
| **Feature Flags & OTel Collector** | [`Flagsmith/flagsmith`](https://github.com/Flagsmith/flagsmith) + [`open-telemetry/opentelemetry-collector`](https://github.com/open-telemetry/opentelemetry-collector) | BSD-3 / Apache-2.0 | 10,607 / 7,824 | Python / Go | Safe regional/regulatory flags (e.g., GSTN EWB hold flags) & vendor-neutral OTLP trace/metric pipeline. Replaces AGPL `Unleash`/FCL `Flipt`. |
| **Freight Reference, ADR & Digital Twin** | [`SoapyRED/freightutils-mcp`](https://github.com/SoapyRED/freightutils-mcp) + [`tuhinsahai/ISOMORPH`](https://github.com/tuhinsahai/ISOMORPH) + [`SupplyChainSimulation/InventOpt`](https://github.com/SupplyChainSimulation/InventOpt) + [`DominicFinn/open_tms`](https://github.com/DominicFinn/open_tms) + [`wearewarp/warp-tools`](https://github.com/wearewarp/warp-tools) | MIT | 8 / 8 / 3 / 34 / 7 | TS / Python | 2,939 UNECE ADR 2025 DG rules, ISO 14083/GLEC calculator, SimPy/NetworkX Digital Twin disruption simulation, TS TMS/YMS/detention domain patterns. |
| **Open Logistics Protocol Specs** | `opentripmodel/otm5-change-requests`, `dcsaorg/*` (`DCSA-TNT`, `DCSA-Edocumentation`, `DCSA-Reefer-Commercial`, `DCSA-JIT`), `beckn/protocol-specifications`, `ONDC-Official/ONDC-LOG-Specifications` | Open Specs | — | JSON/YAML | Official canonical schemas for OTM5 v5.9 (`weighEvent`), DCSA eBL 3.0.3 / T&T 3.0 / Reefer, and Beckn/ONDC logistics. |

---

## 3. Copyleft & Source-Available Repositories Flagged (Do Not Embed in Core)

| Repository | Verified License | Risk & Handling Policy |
| :--- | :--- | :--- |
| `fleetbase/fleetbase` (5,014★) | **AGPL-3.0** | Strong network-copyleft triggers source disclosure for SaaS users. Inspect as domain UX reference only; build FleetMatch Ω core natively. |
| `documenso/documenso` (15,958★) | **AGPL-3.0** | Use licensed e-sign APIs (Aadhaar eSign / DigiLocker / DocuSign) or run strictly unmodified as an isolated service only if AGPL disclosure is acceptable. |
| `Unleash/unleash` (14,352★) | **AGPL-3.0** (server) | Replaced by **Flagsmith (`BSD-3-Clause`)**. |
| `zammad/zammad` (6,159★) | **AGPL-3.0** | Support ticketing handled via custom-built module or isolated MIT/commercial helpdesk boundary. |
| `frappe/erpnext` (41,748★) & `resilient-tech/india-compliance` (291★) | **GPL-3.0** | Valuable *reference documentation* for Indian GST/EWB/IRN rules; never copy code into non-GPL services. |
| `steve-community/steve` (1,154★) | **GPL-3.0** | Replaced by **`citrineos/citrineos-core` (`Apache-2.0`)** supporting newer OCPP 2.0.1. |
| `restatedev/restate`, `novuhq/novu`, `emqx/emqx`, `redpanda-data/redpanda` | **BSL 1.1** | Replaced by pure permissive **`temporalio/temporal` (`MIT`)**, native Temporal+provider notification workers, **`vernemq/vernemq` (`Apache-2.0`)**, and **`apache/kafka`/`nats-server` (`Apache-2.0`)**. |
| `flipt-io/flipt` (4,954★) | **Fair Core License 1.0** | Replaced by **Flagsmith (`BSD-3-Clause`)**. |
| `timescale/timescaledb` (23,910★) | **Apache-2.0 / TSL** | Avoid TSL-licensed compression features; use **PostgreSQL 17 declarative partitioning + PostGIS + `ClickHouse` (`Apache-2.0`)**. |
| `chatwoot/chatwoot` (40,822★), `SigNoz/signoz` (32,766★), `karrioapi/karrio` (815★) | **Mixed / Custom Enterprise Directories** | Core MIT/Apache-2.0 vs proprietary `enterprise/`/`ee/` directories—audit exact file paths before self-hosting or isolate via API. |
