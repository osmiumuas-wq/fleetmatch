# FleetMatch — Master Product & Architecture Concepts Brief

* **Author:** FleetMatch Architecture Team (Individual Author Sign-Off Pending)
* **Date:** `2026-11-30`
* **Status:** Round 2 Goldfish Hardened — Synchronized to Constitution `v1.2.0`

---

## 1. Problem Statement & Overview

Road-freight operations across unorganized and multi-tier brokered networks break at physical–digital custody boundaries: brokers hide subcontracting while risking margin leaks, unverified spot carriers bypass statutory fitness checks during off-hour dispatches, rural dead zones halt ePOD capture or corrupt local queues, and mixed cash/escrow flows violate **RBI Payment Aggregator (Sept 15, 2025)** escrow rules.

**FleetMatch** coordinates this ecosystem without owning trucks, warehouses, weighbridges, fuel pumps, or insurance underwriting balance sheets across **20 Business Divisions**, **10 Cross-Cutting Assurance Systems**, **12 Participant Types**, **12 Intelligence Modules (including SimPy/NetworkX Digital Twin)**, and **6 Physical–Digital Operational Seams**. Rather than deploying distributed daemons on Day 1, Phase 1 runs as a **Collapsible Modular Monolith** (`Fastify 5`, `PostgreSQL 17.2 + PostGIS 3.5`, `PgBouncer`, unified `Next.js 15` web app, `< 18 KB` Fastify SSR consignee HTML, and `Expo SDK 52`) governed by Article III promotion gates.

---

## 2. Core Contradictions Resolved

1. **Full 20-Division Vision vs. Lean Phase 1 Execution (`DEC-001`, `DEC-002`):** Freeze single-writer schema ownership (`9` active Phase 1 schemas, `16` Phase 2–6 expansion schemas) and downward DAG dependencies (`Level 3 -> 2 -> 1 -> 0`) upfront while shipping strictly core FTL execution (`S01`–`S17`) in `001-phase1-foundation`.
2. **Multi-Party Operational Transparency vs. Commercial Confidentiality (`P7`, `DEC-008`):** Separate `execution_graph` (`core_exec`) from shipper vs carrier leg views (`div_freight.quotes` vs `quote_carrier_offers` + bilateral `commercial_envelopes`), isolating internal platform fees/COGS inside `div_freight.envelope_internal_margins` (`0` access to `app_runtime`).
3. **Offline Autonomy vs. Non-Double-Booking (`P2`, `DEC-009`):** Server-serialized CAS (`div_freight.tenders`) paired with `core_exec.capacity_leases` (`EXCLUDE USING gist` across vehicles and drivers) prevents overlap; mobile `expo-sqlite` `STRICT` `evidence_outbox` locks deletion until authenticated HTTPS `server_receipt_id` arrives while preserving SHA-256 chain tombstones on `E1`.
4. **DPDP User Erasure vs. 72-Month CGST Retention (`DEC-007`):** Separate `(subject_pseudonym_id, retention_tier)` DEKs (`OPERATIONAL_ERASABLE` vs `CGST_72M` vs `LEGAL_HOLD`), deleting operational S3 media and DEKs in `O(1)` while retaining immutable `CGST_72M` `structural_hash` records.
5. **Custody Segregation Under RBI PA Rules (`DEC-004`):** Pin each primary settlement to `PA_ESCROW` (`Razorpay Route`) or `OFF_ESCROW_UTR`, isolating fuel/bata advances on `WORKING_CAPITAL_ADVANCE` with `verify_entry_on_commit()` (`SECURITY DEFINER`) enforcing zero commingling.

---

## 3. Canonical Reference Links

* **Governing Constitution:** [.specify/memory/constitution.md](.specify/memory/constitution.md)
* **Domain & Glossary Master (Doc 1 of 5):** [docs/architecture/01-complete-business-domain-spec.md](docs/architecture/01-complete-business-domain-spec.md)
* **Operational Workflows & FSM (Doc 2 of 5):** [docs/architecture/02-master-operational-workflows.md](docs/architecture/02-master-operational-workflows.md)
* **Data, Ledger & Ports (Doc 3 of 5):** [docs/architecture/03-master-data-and-integration-spec.md](docs/architecture/03-master-data-and-integration-spec.md)
* **Risk, Safety & Compliance (Doc 4 of 5):** [docs/architecture/04-risk-safety-and-compliance-constitution.md](docs/architecture/04-risk-safety-and-compliance-constitution.md)
* **Global Scale & Intelligence (Doc 5 of 5):** [docs/architecture/05-global-scalability-and-expansion-spec.md](docs/architecture/05-global-scalability-and-expansion-spec.md)
* **Phase 1 UI Screen Inventory:** [docs/architecture/06-phase1-ui-screen-inventory-and-flows.md](docs/architecture/06-phase1-ui-screen-inventory-and-flows.md)
* **Phased Roadmap & Feature Matrix:** [docs/roadmap/07-phased-implementation-blueprint.md](docs/roadmap/07-phased-implementation-blueprint.md) · [docs/roadmap/features.csv](docs/roadmap/features.csv)
* **Phase 1 Build Specs & Schemas:** [specs/001-phase1-foundation/spec.md](specs/001-phase1-foundation/spec.md) · [plan.md](specs/001-phase1-foundation/plan.md) · [tasks.md](specs/001-phase1-foundation/tasks.md) · [data-model.sql](specs/001-phase1-foundation/data-model.sql) · [driver-outbox.sqlite.sql](specs/001-phase1-foundation/driver-outbox.sqlite.sql) · [openapi.yaml](specs/001-phase1-foundation/openapi.yaml)
