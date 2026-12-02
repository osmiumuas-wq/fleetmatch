# Implementation map

This document connects the constitution (`.specify/memory/constitution.md`) and the 20-division gap analysis to the running code. It also says plainly what this build mocks and what it does not cover yet.

## Architecture in one paragraph

A modular monolith (DEC-001). `apps/api` is a single Fastify 5 process on Node 24 with one PostgreSQL database split into schemas by domain: `core`, `fleet`, `trust`, `freight`, `exec`, `compliance`, `ledger`, `market`, `care`, `risk`, `intel` and `support`. Every request runs in a transaction that sets the tenant context (`app.org_id`, `app.user_id`, `app.org_type`) and switches to the non-owner role `fm_app`. Multi-party commands (awarding a tender, settlement, evidence ingestion) run in explicit system transactions with ownership checks in code. Domain events go to a transactional outbox and drive in-process handlers, a PostgreSQL job queue (`FOR UPDATE SKIP LOCKED`), webhooks and notifications. `packages/shared` holds the pure domain logic that must agree byte for byte between the phone and the server: money, GST/TDS, JCS canonical JSON and evidence-chain hashing.

## Principles P1–P12

| # | Principle | How it is enforced | Where / proven by |
|---|---|---|---|
| P1 | Never show unconfirmed capacity as confirmed | The load board offers only trucks and drivers with no overlapping `HOLD`/`COMMITTED` capacity lease. Quote locks hold a price for a short TTL and expire visibly. | `freight-routes.ts` (load board), `modules/freight.ts` · test *an expired quote lock is refused* |
| P2 | Never double-allocate | Tender award is a single-statement compare-and-swap (`… WHERE status = 'OPEN'`). Capacity leases carry a PostgreSQL `EXCLUDE USING gist` constraint on (resource, time range). | `migrations/003_freight_exec.sql`, `modules/freight.ts` · tests *ten carriers racing for one load*, *same truck cannot be committed to two overlapping trips* |
| P3 | Never move cargo without authorization | Gate-out (`AT_PICKUP_LOADING → IN_TRANSIT`) fails closed without an E3/E2 clearance, accepted load proof, and an active e-way bill Part-B when one is required (Red Legal Hold). The driver app disables the button, and the server refuses anyway. | `modules/exec.ts` (`transitionTrip`), `modules/compliance.ts` · lifecycle test |
| P4 | Never release payments without approval | Payouts are created only after the 3-way audit (contract rate × evidence grade E4/E5 or documented override × invoice). Disputes hold payouts. Bank-account changes lock payouts for 48 h, need a penny-drop name match, and need ops approval. | `modules/settlement.ts` · tests *booking to settled payout*, *payout bank change locks payouts for 48 hours* |
| P5 | Never falsify evidence | Each driver event is canonicalised (JCS), SHA-256 hash-chained and signed with a non-extractable device key (Ed25519, ES256 fallback). The server recomputes everything and quarantines failures as E1. It never edits them. Evidence, events and the audit log are append-only with UPDATE/DELETE/TRUNCATE guards. | `packages/shared/src/chain.ts`, `apps/web/src/lib/driver-chain.ts`, `modules/exec.ts` (`ingestEvidence`) · tests *audit log is hash-chained and immutable* |
| P6 | Never hide incidents or silently change terms | Exceptions are immutable incident records with severity and SLA. Commercial changes are differential amendments with credit/debit notes. Dispute resolutions never edit originals. Every state change is in the trip timeline and the audit chain. | `modules/exec.ts`, `modules/settlement.ts`, `finance-routes.ts` |
| P7 | Never leak another organisation's data | `ENABLE` + `FORCE ROW LEVEL SECURITY` on every tenant table, evaluated as `fm_app`. Transactions without a tenant context fail closed. Shippers never see carrier payout, carriers never see shipper price, and drivers get a commercially redacted view. PII lives in an AES-256-GCM vault with per-subject keys. | `migrations/001–006`, `db/client.ts`, `platform/vault.ts` · `security.test.ts` (8 tests) |
| P8 | No AI recommendation overrides legal or operational constraints | Pricing, matching, backhaul and the digital twin only suggest. Every acceptance goes through the same deterministic compliance gates, margin floor and capacity locks as a manual action. | `modules/pricing.ts`, `modules/intel.ts` |
| P9 | Never trade driver safety for time | Penalty-exempt halt reasons (police, no-entry, weather, rest, medical) do not count against on-time. The driver app locks forms above 15 km/h. SOS alerts the fleet, platform ops and family contacts. Dwell prompts are answered, not penalised. | `packages/shared/src/domain.ts` (`PENALTY_EXEMPT_REASONS`), `pages/driver/DriverApp.tsx`, `driver-routes.ts` |
| P10 | Never claim verification without evidence and expiry | Credentials store tier (E2 document review / E3 registry), source, evidence hash, validity and TTL. Expired documents block dispatch. Scheduled scans warn ahead of expiry. | `modules/compliance.ts`, `modules/fleet.ts` |
| P11 | Never launch a service without accountable fulfilment | Every service category has an explicit fulfilment state machine (order / booking / dispatch). Completion requires the customer's 4-digit code, and ratings feed the partner's score. | `packages/shared/src/domain.ts` (`ORDER_STATUS_FLOW`), `market-routes.ts` |
| P12 | Never scale a loss-making operation | The quote engine enforces fee > COGS and COGS ≤ 15 % of net contribution in integer paise. Contract rates that would leave the carrier under half the market rate are refused. | `modules/pricing.ts` · `tax.test.ts` (margin floor), lifecycle test (unviable rate) |

## India compliance built in

- **GST for road freight (GTA):** 5 % reverse charge, 5 % forward charge, and 18 % forward charge with ITC per carrier declaration. The platform fee leg is billed separately. Rule 48(4) e-invoice flags. Intrastate CGST + SGST and interstate IGST splits that sum exactly.
- **TDS** under the Income-tax Act 2025 (s.393/397): transporter declaration (≤ 10 vehicles) → 0 %, PAN-less → 20 %, single/aggregate thresholds.
- **E-way bill:** ₹50,000 threshold, Part-B update before gate-out, ship-to flag.
- **RBI payment-aggregator custody:** tri-track ledger (PA escrow, off-escrow with UTR proof, working-capital advances) plus a separate marketplace track. Database triggers prevent commingling. Hourly reconciliation against the escrow statement, with a dead-man alert.
- **DPDP Act 2023:** purpose-specific consent with notice versions in English, Hindi and Tamil. Data export. Erasure by crypto-shredding, with the 72-month CGST statutory tier retained in pseudonymised form.

## The 20 divisions: what is in this build

| Division / system | In this build |
|---|---|
| Freight marketplace | Instant quote with market benchmark, fixed-price or bid tenders, quote lock, load board with net-payout card (GST/TDS/net), match score, deadhead, contracts with lane rates, escalation of uncovered loads |
| Fleet & carrier operations | Vehicle and driver registry, document health, maintenance, fuel economy, driver expense approval, spend policies, jobs board |
| Control tower | Live map, exceptions by severity, E1 quarantine queue, compliance/EWB holds, POD ageing, SOS acknowledgement |
| Trip execution & POD | Trip FSM, proxy mode B for fleets without smartphones, handoff/abort-rescue, consignee zero-login POD with dock PIN or offline code, PDF receipts and invoices |
| Settlement & finance | Double-entry ledger, escrow, advances (≤ 50 % of payout), payouts, refunds, CN/DN, invoices, CSV export, bank change cool-down |
| Dispute resolution | Evidence-linked cases, messages with internal notes, SLA, split/full outcomes as differential memos, withdrawal |
| Cargo protection | Per-shipment insurance, claims with the evidence packet attached, weighbridge slips with overload/discrepancy alerts |
| Compliance & regulatory | Gate clearance, provisional E2 with SLA, e-way bill Part-B, credential review desk, expiry scanning |
| Fraud & risk / Risk & Assurance Centre | Explainable signals (duplicate booking, payee change, GPS spoofing), human review, appealable trust events, riskiest-org view |
| TrustGraph | Explainable trust score as a named sum of components, events, appeals, ratings |
| Driver super-app | Offline signed outbox, ≤ 3 big actions, halt reasons, SOS, help nearby with ordering, road reports, money manager, family connect, jobs, consent, EN/HI/TA |
| Service networks | Universal search and booking across all categories, fleet-account payment with spend controls, partner order queue and listings |
| Intelligence & digital twin | Lane rate index, demand/supply forecasts, backhaul matching, carbon (ISO 14083/GLEC), SLA scorecards, platform BI, seeded network simulator with baseline comparison |
| Customer experience | Support tickets with priority SLAs, agent desk, internal notes, CSAT, notifications |
| Data governance | Hash-chained audit log with on-demand verification, PII vault, retention tiers, consent records |
| Business continuity | Provider health, fault injection drills, documented degraded modes, scheduled task and queue status, feature flags |
| Developer platform | Scoped API keys, signed webhooks with retries, OpenAPI at `/docs`, idempotency keys |

## What is mocked or not built yet

Payments, registries (VAHAN, SARATHI, ULIP), GSP/e-way bill, SMS/WhatsApp, routing and storage run through deterministic mock adapters behind ports (see the README). Swapping in a real provider means implementing one interface.

Not built yet:
- The native mobile app (DEC-009 targets Expo + SQLite). This build has a PWA with an IndexedDB outbox that follows the same signing and chain contract.
- Voice assistance, and languages beyond English, Hindi and Tamil.
- Phase 3 hardware evidence (E4 from IoT seals and weighbridge serial links).
- Multi-region deployment, plus the OpenTelemetry and pg-boss promotions from DEC-006 and DEC-014. The job queue is a minimal in-database equivalent.

The PostgreSQL server path is exercised by `scripts/smoke-postgres.mjs` and its CI job. The full integration suite runs on PGlite (the same SQL).
