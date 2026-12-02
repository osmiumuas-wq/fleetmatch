# Implementation Plan: FleetMatch Phase 1 Foundation

**Branch:** `001-phase1-foundation` | **Date:** `2026-11-30` | **Spec:** [spec.md](./spec.md) | **Tasks:** [tasks.md](./tasks.md)
**Governing Constitution:** [constitution.md](../../.specify/memory/constitution.md)

---

## Problem Statement, Goals, Alternatives & Limits

### Problem Statement
Translating FleetMatch's 20-division logistics architecture into buildable software without boundary rules risks cross-schema SQL coupling, multi-app session fragmentation, bloated local containers, and runtime `FORCE RLS` or accounting failures under concurrent dispatch.

### Goals & Non-Goals
* **Goals:** Deliver the complete Phase 1 vertical slice inside a **Modular TypeScript Monolith** (`Fastify 5` + `PostgreSQL 17.2 + PostGIS 3.5` + `PgBouncer` + `Next.js 15` unified web + `< 18 KB` Fastify SSR Consignee HTML + `Expo SDK 52`), pinning every Phase 1 package, Docker image tag, external provider, and test runner (`Zero-Decision` rule).
* **Non-Goals:** Running `Temporal`, `Blnk`, `Kafka`, `ClickHouse`, `PowerSync`, `DuckDB`, `Valhalla`, `VROOM`, or `Gotenberg` inside Phase 1 builds.

### Alternatives Considered & Limits
* **3 Next.js Web Apps + Separate Consignee PWA vs Unified `apps/web` + Fastify SSR HTML:** Consolidated into one `Next.js 15` app with App Router parenthesized route groups `(shipper)`, `(fleet)`, `(ops)` plus zero-dependency typed HTML escaping templates in `apps/api` (`< 18 KB` gzipped), eliminating cross-origin session churn and PWA bundle bloat.
* **BullMQ + Redis vs `pg-boss 10` Polling Worker:** Chosen `pg-boss 10` on a dedicated non-PgBouncer DB session pool so Phase 1 avoids operating a separate Redis cluster while preserving ACID PostgreSQL job transactionality.
* **Operational Limits:** All DB queries enforce `lock_timeout = '2000ms'` and fail-loud `app.tenant_id` (`22023`) via `SELECT set_config('app.tenant_id', $1, true)` inside `tx.begin()`.

---

## Pinned Phase 1 Stack & Technical Context

* **Runtime / Languages:** `Node.js 24 LTS`, `TypeScript 5.7+`, `pnpm 9` + `Turborepo`
* **Backend (`apps/api`):** `Fastify 5`, `postgres` (`postgres.js` w/ `prepare: false` on PgBouncer pool + dedicated direct DB session pool for `pg-boss 10` polling worker), `Better-Auth` (`MIT`), zero-dependency typed HTML escaping helper for SSR routes (`/c/track/:roToken`, `/c/pod/:actionToken` `< 18 KB` gzipped), `pdfkit` (`packages/reports`, `MIT`), `@opentelemetry/sdk-node`
* **Frontend Web (`apps/web`):** Unified `Next.js 15` (`App Router`, React 19) using `(shipper)/shipper/*` (`S01`–`S05`), `(fleet)/fleet/*` (`S06`–`S09`), and `(ops)/ops/*` (`S16`–`S17`) route groups sharing `packages/ui`
* **Driver Mobile (`apps/mobile-driver`):** `Expo SDK 52` (`React Native 0.76`) + `expo-sqlite` (`SQLite >= 3.37` WAL `STRICT`)
* **Pinned Local Docker Profile (`infra/docker-compose.dev.yml`):** `postgis/postgis:17-3.5-alpine` (`1,200 MB`), `edoburu/pgbouncer:v1.23.1-p1` (`128 MB`), `minio/minio:RELEASE.2025-02-18T16-25-55Z` (`384 MB`), `app-api` (`1,024 MB`), `mock-adapters` (`:4010`, `256 MB`) — total `2,992 MB < 4 GB`
* **Pinned External Providers (Behind `4` Ports in `packages/ports`):** `Mappls Routes API` (`MapsRoutingProvider`), `Razorpay Route` (`PaymentRailAdapter`), `ULIP NAPIX + NIC EWB v1.03 GSP_A` (`ComplianceGspAdapter`), `S3 / MinIO` (`MediaStoragePort`). *(`core_ledger` runs synchronously via `packages/core-ledger`.)*
* **Testing & Linting Toolchain:** `Vitest` (incl. Node 24 native `node:sqlite`), `Playwright`, `k6`, `dependency-cruiser`, `scripts/check-sql-boundaries.mjs`, `pnpm licenses list --prod`, `@redocly/cli` w/ committed `redocly.yaml`

---

## Monorepo Target Layout (`apps/*`, `packages/*`)

```text
fleetmatch/
├── package.json, pnpm-workspace.yaml, turbo.json, tsconfig.base.json, vitest.config.ts, playwright.config.ts, .dependency-cruiser.cjs, redocly.yaml
├── scripts/{check-licenses.mjs, check-sql-boundaries.mjs, run-migrations.mjs}
├── apps/
│   ├── api/                        # Fastify 5 bootstrap, JWT hooks, SSR consignee HTML (S14-S15), routes, pg-boss worker, Dockerfile
│   ├── web/                        # Consolidated Next.js 15 App Router: (shipper), (fleet), (ops) + next.config.ts + layout.tsx
│   └── mobile-driver/              # Expo SDK 52 + expo-sqlite WAL STRICT (S10-S13) + app.json + _layout.tsx
├── packages/
│   ├── ports/                      # 4 pure external-provider TS interfaces (PaymentRail, Maps, ComplianceGsp, MediaStorage)
│   ├── observability/              # OTel traceparent, regex PII/margin scrubber, allowlisted Prometheus metrics
│   ├── core-auth/                  # Level 0: Better-Auth, withTenantContext, idempotency, feature_flags, domain_outbox + DLQ
│   ├── core-pii/                   # Level 0: AES-256-GCM AAD pii_vault + per-tier DEK crypto-shredding + structural_hash
│   ├── div-fleet/                  # Level 1: Carriers, vehicles, drivers, Sec 393(4), Payee-of-Record 48h bank lock
│   ├── div-trust/                  # Level 1: Verification TTL credentials, DPDP consent, E1 quarantine queue
│   ├── div-freight/                # Level 2: transport_orders, quotes/carrier offers (P12 floor), tenders (CAS), envelopes, internal margins, memos
│   ├── div-compliance/             # Level 2: TaxRuleEngine, tds_fy_accumulators, ULIP/EWB clearances, flag snapshots
│   ├── core-exec/                  # Level 3: trips, trip_participants, capacity_leases, evidence_records + telemetry schema writer
│   ├── core-ledger/                # Level 3: PG17 ACID double-entry ledger, 3-Way Audit, Disputes holdback, T+1 PA batches, 4-Way Recon
│   ├── reports/                    # Level 4: role-scoped pdfkit leg PDFs & redacted CSV export service (isolated from core_exec)
│   ├── adapters-india/             # Live + deterministic :4010 mock server (Mappls, Razorpay Route, ULIP NAPIX, NIC EWB GSP_A, S3)
│   └── ui/                         # Shared Next.js UI primitives (7-state boundary wrappers, masked payout cards, hold banners)
├── infra/
│   ├── docker-compose.dev.yml      # Infra profile (postgres, pgbouncer, minio) + App profile (app-api, mock-adapters)
│   ├── pgbouncer/{pgbouncer.ini, userlist.txt}
│   └── migrations/001_phase1_foundation.sql
└── tests/{unit, integration, security, tax-vectors, e2e, chaos, synthetic}/
```

---

## Review Focus (Top 5 Spec-Implied Failure Modes Pinned to Tasks)

1. **PgBouncer Transaction Pool GUC Leakage & `tenders` CAS RLS Errors** → Pinned in `T004` + `T006` (`tests/security/catalog-audit.test.ts` + `tests/security/rls-pool-isolation.test.ts` testing `22023` fail-loud empty GUC, non-superuser `fleetmatch_api`, `tenders` `WITH CHECK`, and inaccessible `envelope_internal_margins`).
2. **Concurrent Double Allocation of Vehicle or Driver Across Tenders** → Pinned in `T010` (`tests/chaos/capacity-lease-concurrency.test.ts` launching 100 parallel accepts asserting 1 `200 OK` + 99 `409 CAPACITY_CONFLICT` via `div_freight` CAS + `core_exec` `EXCLUDE USING gist`).
3. **Mobile SQLite Outbox Tampering & `E1` Tombstone Sequence Break** → Pinned in `T015` (`tests/unit/sqlite-outbox-triggers.test.ts` via Node 24 `node:sqlite` + server `E1` chain verification proving `BEFORE DELETE` aborts and `seq+1` hashes validate after `QUARANTINED_E1`).
4. **Cross-Track Ledger Commingling, Wrong Polarity & Escrow Parity Drift** → Pinned in `T017` + `T020` (`tests/integration/ledger-tri-track.test.ts` + `tests/integration/recon-monitors.test.ts`).
5. **Commercial Margin & PII Leak Across API, Mobile Sync, SSR HTML, `pdfkit` & CSV** → Pinned in `T021` (`tests/security/cross-role-margin-canary.test.ts`).
