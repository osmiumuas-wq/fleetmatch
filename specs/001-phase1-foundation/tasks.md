# Tasks: FleetMatch Phase 1 Foundation

**Inputs:** [spec.md](./spec.md), [plan.md](./plan.md), [data-model.sql](./data-model.sql), [driver-outbox.sqlite.sql](./driver-outbox.sqlite.sql), [openapi.yaml](./openapi.yaml)
**Discipline:** Strict TDD (`Write failing test -> Verify fail -> Implement minimal module -> Verify pass`). Every task defines exact repository manifests, edge-case coverage, and CLI verification commands.

---

## Phase 1: Workspace, Local Stack & Compliance Gates

- [ ] **T001** Initialize pnpm/Turborepo workspace, test configs, DAG linter & static SQL boundary checker.
  * **Write:** `package.json` (root scripts incl. `"db:migrate"`, `"lint:boundaries"`, `"lint:sql"`), `pnpm-workspace.yaml`, `turbo.json`, `tsconfig.base.json`, `vitest.config.ts`, `playwright.config.ts`, `.dependency-cruiser.cjs` (encoding downward DAG levels `0..4`), `scripts/check-sql-boundaries.mjs` (AST/regex verifier ensuring each package under `packages/<schema>` queries only its own PostgreSQL schema).
  * **Test:** `tests/unit/boundary-lint.test.ts` (asserts deliberate cross-module import triggers exit 1 in `dependency-cruiser` AND deliberate cross-schema SQL string triggers exit 1 in `check-sql-boundaries.mjs`).
  * **Verify:** `pnpm lint:boundaries && pnpm lint:sql && pnpm vitest run tests/unit/boundary-lint.test.ts`

- [ ] **T002** Create `< 4 GB RAM` local dev Docker Compose profiles (`infra` vs `app` profile) + PgBouncer auth files.
  * **Write:** `infra/docker-compose.dev.yml` (`postgres` [`postgis/postgis:17-3.5-alpine`, `1200m`], `pgbouncer` [`edoburu/pgbouncer:v1.23.1-p1`, `128m`], `minio` [`minio/minio:RELEASE.2025-02-18T16-25-55Z`, `384m`] in default `infra` profile; `app-api` [`1024m`] & `mock-adapters` [`256m`] under `profiles: ["full"]`), `infra/pgbouncer/pgbouncer.ini` (`pool_mode = transaction`), `infra/pgbouncer/userlist.txt` (`fleetmatch_api` + `fleetmatch_worker` credentials), `.env.example`.
  * **Test:** `tests/integration/compose-health.test.ts` (asserts Postgres PostGIS extension + PgBouncer transaction pool `prepare: false` + MinIO health within memory caps).
  * **Verify:** `docker compose -f infra/docker-compose.dev.yml up -d && pnpm vitest run tests/integration/compose-health.test.ts`

- [ ] **T003** Configure CI SBOM license allowlist & committed OpenAPI lint ruleset.
  * **Write:** `redocly.yaml`, `.github/workflows/ci-gates.yml`, `scripts/check-licenses.mjs` (enforcing `MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `PostgreSQL`, `ISC`, `Unlicense`, `0BSD` over `pnpm licenses list --prod`).
  * **Test:** `tests/unit/license-gate.test.ts` (rejects fixture `AGPL-3.0`, `GPL-3.0`, `BSL-1.1`, `TSL`, `FCL-1.0`).
  * **Verify:** `pnpm vitest run tests/unit/license-gate.test.ts && npx @redocly/cli lint specs/001-phase1-foundation/openapi.yaml --config redocly.yaml`

---

## Phase 2: Foundational Kernel & External Ports

- [ ] **T004** Apply PG17 migration & automated security catalog verifier.
  * **Write:** `infra/migrations/001_phase1_foundation.sql` (verbatim synced from `specs/001-phase1-foundation/data-model.sql` incl. pre-seeded `feature_flags`, `2026-11..2027-02` telemetry partitions & default `tax_rule_snapshots`), `scripts/run-migrations.mjs`.
  * **Test:** `tests/security/catalog-audit.test.ts` (asserts non-superuser `fleetmatch_api` role `lock_timeout = 2000ms` w/o `BYPASSRLS`, `relforcerowsecurity = true` across all non-partitioned multi-tenant tables filtering `pg_class WHERE NOT relispartition`, `security_invoker = true` on `v_tenant_pings`, zero monetary columns in `core_exec`, `SELECT` denied to `app_runtime` on `envelope_internal_margins`).
  * **Verify:** `pnpm db:migrate && pnpm vitest run tests/security/catalog-audit.test.ts`

- [ ] **T005** **[P]** Implement `packages/ports`, `packages/observability`, and `packages/adapters-india` (live + `:4010` mock server).
  * **Write:** `packages/ports/{package.json, tsconfig.json, src/index.ts}` (`4` external ports), `packages/observability/{package.json, tsconfig.json, src/{index.ts, otel.ts, scrubber.ts, metrics.ts}}`, `packages/adapters-india/{package.json, tsconfig.json, Dockerfile, src/{index.ts, mappls.ts, razorpay-route.ts, ulip-napix.ts, nic-ewb-gspa.ts, s3-media.ts, mock-server.ts}}` (mock server on `:4010` supporting `X-Mock-Fault: ULIP_504 | GSP_503 | EWB_5002 | PA_CAPTURE_FAIL`).
  * **Test:** `tests/unit/observability-adapters.test.ts` (proves regex scrubbers mask PAN/GSTIN/`amount_minor`, Prometheus metric helper rejects forbidden `trip_id` label, and `:4010` mock triggers fault headers accurately).
  * **Verify:** `pnpm vitest run tests/unit/observability-adapters.test.ts`

- [ ] **T006** Implement `packages/core-auth` (`Better-Auth`, `withTenantContext`, `idempotency_keys`, `domain_outbox` + DLQ publisher).
  * **Write:** `packages/core-auth/{package.json, tsconfig.json, src/{index.ts, auth.ts, tenant-tx.ts, idempotency.ts, outbox-publisher.ts}}` (`tenant-tx` executes `SELECT set_config('app.tenant_id', $1, true)` inside `tx.begin()`, increments `fm_pg_pool_stale_guc_detected_total` from `T005` on residual dirty GUC; `auth.ts` invokes `SECURITY DEFINER` RPCs `onboard_organization`, `create_auth_session`, `issue_verification_otp`, `verify_verification_otp`; `outbox-publisher` handles `core_auth.domain_outbox` + `outbox_dlq` head-of-line isolation while keeping Level 0 free of Level 3 telemetry dependencies).
  * **Test:** `tests/security/rls-pool-isolation.test.ts` & `tests/unit/outbox-publisher.test.ts` (asserts un-wrapped queries fail loud with `22023 RLS_CONTEXT_MISSING`, zero cross-tenant pool leak, and DLQ head-of-line isolation by `partition_key`).
  * **Verify:** `pnpm vitest run tests/security/rls-pool-isolation.test.ts tests/unit/outbox-publisher.test.ts`

- [ ] **T007** **[P]** Implement `packages/core-pii`: per-retention-tier DEK envelope encryption, S3 operational deletion & crypto-shredding.
  * **Write:** `packages/core-pii/{package.json, tsconfig.json, src/{index.ts, vault-service.ts}}` (uses `PII_MASTER_KEY_HEX` w/ 12B IV + 16B tag in `wrapped_dek`, enforces deterministic `field_type -> retention_tier` map `{PHONE, EMAIL, SELFIE, ANPR_MEDIA, GPS_TRACE_DEK -> OPERATIONAL_ERASABLE; LEGAL_NAME, PAN, GSTIN, DL_NO, DOB, AADHAAR, BANK_ACCT -> CGST_72M}`, computes `structural_hash = SHA256(jurisdiction_code|subject_pseudonym_id|retention_tier|sorted_comma_tax_ids)`, and invokes `MediaStoragePort.deleteObjects()` on `OPERATIONAL_ERASABLE` shred).
  * **Test:** `tests/unit/pii-crypto-shred.test.ts` (proves shredding `OPERATIONAL_ERASABLE` destroys phone/selfie + S3 key and sets `masked_display = '[SHREDDED]'` while retaining `CGST_72M` `GSTIN`/`PAN` and `structural_hash`).
  * **Verify:** `pnpm vitest run tests/unit/pii-crypto-shred.test.ts`

---

## Phase 3: Fleet, Freight Quoting (`P12`), Exclusive `CAS` & Fastify API (`US1`)

- [ ] **T008** **[P]** Implement `packages/div-fleet` + `packages/div-trust`: carriers, vehicles, drivers (`DOB` vault ref), `Sec 393(4)` `<= 10` check, `48h` bank lock & DPDP consent.
  * **Write:** `packages/div-fleet/{package.json, tsconfig.json, src/{index.ts, fleet-service.ts, bank-lock.ts}}`, `packages/div-trust/{package.json, tsconfig.json, src/{index.ts, credential-service.ts, consent-service.ts, quarantine-service.ts}}`.
  * **Test:** `tests/integration/fleet-trust.test.ts` (asserts `Sec 393(4)` allows `1..10` vehicles and rejects `11`, `48h` bank lock raises `409 PAYEE_BANK_COOLDOWN_LOCK`, and expired `SARATHI_DL` blocks readiness).
  * **Verify:** `pnpm vitest run tests/integration/fleet-trust.test.ts`

- [ ] **T009** Implement `packages/div-freight`: `transport_orders`, `P12` integer quoting (`quotes` vs `quote_carrier_offers` + internal margin RPC), `300s` `quote_lock`, `3PL` `handoff_ref`, and tender CAS helper.
  * **Write:** `packages/div-freight/{package.json, tsconfig.json, src/{index.ts, order-service.ts, quote-engine.ts, tender-cas.ts, subcontract-service.ts}}`.
  * **Test:** `tests/integration/freight-quote-margin.test.ts` (proves `700/4300 > 15%` rejects `MARGIN_FLOOR_VIOLATION`, `quotes` vs `quote_carrier_offers` hides take-rate, `quote_lock` expires at `> 300s`, and `envelope_internal_margins` rejects `app_runtime` `SELECT`).
  * **Verify:** `pnpm vitest run tests/integration/freight-quote-margin.test.ts`

- [ ] **T010** Implement `packages/core-exec` capacity lease allocator (`vehicle_id` + `driver_pseudonym_id` GIST), device handoff, telemetry ingest (with `telemetry_quarantine`) & breakdown abort-rescue.
  * **Write:** `packages/core-exec/{package.json, tsconfig.json, src/{index.ts, lease-allocator.ts, evidence-ingest.ts, telemetry-ingest.ts, abort-rescue.ts}}` (`lease-allocator` invokes downward `div-freight.lockAndAwardTender` CAS, inserts `trips`, `trip_participants`, `capacity_leases`, and appends event via `core-auth.appendOutboxEvent`; `telemetry-ingest` routes future timestamps `> now() + 5m` to `telemetry.telemetry_quarantine` pre-insert).
  * **Test:** `tests/chaos/capacity-lease-concurrency.test.ts` & `tests/integration/telemetry-abort-rescue.test.ts` (100 parallel accepts → 1 `200 OK`, 99 `409`, same-driver 2-truck overlap rejected, future GPS goes to quarantine without touching partitions, and abort creates `parent_order_id` replacement).
  * **Verify:** `pnpm vitest run tests/chaos/capacity-lease-concurrency.test.ts tests/integration/telemetry-abort-rescue.test.ts`

- [ ] **T011** Bootstrap `apps/api` Fastify server & background workers (`Dockerfile`, `boss-worker` + `+60d` partition cron under `fleetmatch_worker`, OpenAPI plugins, `Org`/`Auth`/`Order`/`Quote`/`Tender`/`Fleet`/`Trip`/`Maps`/`Upload`/`Telemetry`/`Privacy` endpoints).
  * **Write:** `apps/api/{package.json, tsconfig.json, Dockerfile, src/{server.ts, workers/{boss-worker.ts, partition-cron.ts}, plugins/{auth.ts, error-handler.ts, idempotency.ts, traceparent.ts}, routes/{auth.ts, maps.ts, fleet.ts, orders.ts, tenders.ts, trips.ts, telemetry.ts, uploads.ts, privacy.ts}}}` (`boss-worker` runs `pg-boss 10` polling mode on direct session URL via `fleetmatch_worker` driving outbox dispatch + `+60d` `telemetry.ensure_monthly_partition`; `auth.ts` exposes `/orgs/onboarding`, `/auth/otp`, `/auth/session`; `fleet.ts` exposes `GET /fleet/profile`, `/fleet/vehicles`, `/fleet/drivers`, `/fleet/payee-accounts`; `trips.ts` exposes `GET /trips` + `/trips/:id/abort-rescue` via `create_rescue_order`).
  * **Test:** `tests/integration/api-orders-tenders.test.ts` & `tests/integration/outbox-dlq-partition.test.ts` (tests `/api/v1/orgs/onboarding`, `/auth/otp`, `/auth/session`, `GET /trips`, `POST /orders` → `TransportOrderSummary`, `POST /tenders/:id/lock`, `409` idempotency SHA-256 mismatch, `REDACTED_ROLE_SCOPE`, and `>= 2` months ahead `telemetry_pings` partition creation).
  * **Verify:** `pnpm vitest run tests/integration/api-orders-tenders.test.ts tests/integration/outbox-dlq-partition.test.ts`

---

## Phase 4: Compliance Engine (`T-4h` ULIP, `EWB GSP_A`, Tax Vectors) & `apps/web` `S01`–`S08` (`US1`, `US2`)

- [ ] **T012** **[P]** Implement `packages/div-compliance`: `TaxRuleEngine`, canonical `flag_config_hash`, `tds_fy_accumulators`, and `calcGstAndTds` golden vectors.
  * **Write:** `packages/div-compliance/{package.json, tsconfig.json, src/{index.ts, tax-engine.ts, fy-accumulator.ts}}` (computes deterministic JCS SHA-256 for `feature_flags.config_hash` `{"blocked_codes":["5002","2323","2325","3039"],"enabled":false}` and `tax_rule_snapshots.flag_config_hash` `{"eway_threshold_inr_paise":5000000,"gst_mode":"56TH_COUNCIL_DUAL_RATE","tds_194c_huf_ind_bps":100,"tds_194c_other_bps":200}`).
  * **Test:** `tests/tax-vectors/india-tax-golden.test.ts` (verifies exact Vectors A–D, `<= 10` truck `0%` exemption, Rs 1,00,000 FY crossing `1%/2%`, `20%` non-PAN, and `flag_ewb_shipto_mandatory` `5002/2323/2325/3039`).
  * **Verify:** `pnpm vitest run tests/tax-vectors/india-tax-golden.test.ts`

- [ ] **T013** Implement `T-4h` / `< 4h` spot compliance orchestrator, manual `E2` gate clearance, `NIC EWB GSP_A` & Red Legal Hold routes.
  * **Write:** `packages/div-compliance/src/compliance-orchestrator.ts`, `packages/core-exec/src/state-transitions.ts` (wraps `core_exec.transition_trip_state` Level 3 FSM transitions keeping Level 2 `div-compliance` DAG-pure), `apps/api/src/routes/compliance.ts` (`POST /api/v1/trips/:id/compliance`, `POST /api/v1/trips/:id/gate-clearance`, `POST /api/v1/trips/:id/ewb/part-b`, `>= 24h` `COMPLIANCE_HOLD` escalation worker calling `update_clearance_status` + `transition_trip_state`).
  * **Test:** `tests/integration/compliance-ewb-e2.test.ts` (verifies `ULIP 504` → manual `E2` `24h` escalation even mid-loading at `AT_PICKUP_LOADING`, `GSP 503` keeps Red Legal Hold blocked on Gate-Out without `E2` bypass, and valid `Part-B` unlocks `IN_TRANSIT`).
  * **Verify:** `pnpm vitest run tests/integration/compliance-ewb-e2.test.ts`

- [ ] **T014** Implement `packages/ui` 7-state primitives and `apps/web` Shipper (`S01`–`S05`) & Fleet (`S06`–`S08`) Next.js 15 routes.
  * **Write:** `packages/ui/{package.json, tsconfig.json, src/{index.ts, StateBoundary.tsx, PayoutCard.tsx, RedHoldBanner.tsx}}`, `apps/web/{package.json, tsconfig.json, next.config.ts, src/app/{layout.tsx, (shipper)/shipper/{onboarding,orders/new,orders,trips/[tripId],finance}/page.tsx, (fleet)/fleet/{assets,marketplace,dispatch}/page.tsx}}`.
  * **Test:** `tests/e2e/shipper-dispatcher-flow.spec.ts` (Playwright verifying `S07` `<= 4` clicks assign `< 30s`, `S08` `<= 2` clicks `Part-B` rescue `< 15s`, `S04` zero rate leak, and all 7 UI states per screen).
  * **Verify:** `pnpm playwright test tests/e2e/shipper-dispatcher-flow.spec.ts`

---

## Phase 5: Offline Mobile Outbox, `E1` Tombstones, SSR Consignee (`US3`)

- [ ] **T015** Implement offline `expo-sqlite` `STRICT` schema, canonical SHA-256/`Ed25519` hashing, `node:sqlite` trigger suite, `E1` tombstone sync & driver/device handoff routes.
  * **Write:** `apps/mobile-driver/{package.json, tsconfig.json, src/db/{schema.ts, outbox-repo.ts, chain-crypto.ts}}`, `apps/api/src/routes/driver.ts` (`GET /api/v1/driver/assignments` w/ `pod_session_secret`, `POST /api/v1/driver/evidence/batch` returning `PARTIAL_MIXED` receipts, `POST /api/v1/trips/:id/proxy-milestones`, `POST /api/v1/trips/:id/handoff` via `rotate_handoff_lease`, `POST /api/v1/trips/:id/quarantine/:evidenceId/resolve`).
  * **Test:** `tests/unit/sqlite-outbox-triggers.test.ts` (Node 24 native `node:sqlite`: tests `BEFORE DELETE` abort on `PENDING`/`QUARANTINED_E1`, `BEFORE UPDATE` immutability incl. `media_sha256`, unlock only after `ACCEPTED` receipt, `assignments_cache.pod_session_secret` presence) & `tests/integration/evidence-tombstone-handoff.test.ts` (`seq=1..4` chain preservation past `QUARANTINED_E1` + `rotate_handoff_lease` rotation).
  * **Verify:** `pnpm vitest run tests/unit/sqlite-outbox-triggers.test.ts tests/integration/evidence-tombstone-handoff.test.ts`

- [ ] **T016** Implement Driver Mobile App screens (`S10`–`S13`) and zero-dependency Fastify SSR Consignee HTML (`S14`–`S15` + `/api/v1/consignee/*`).
  * **Write:** `apps/mobile-driver/{app.json, app/{_layout.tsx, consent.tsx, trip/{active,pickup-exception,unload}.tsx}}` (`TRIP_GPS`, `DL_VERIFICATION`, `ORDER_DOCS` local audio consent, `<= 3` visual actions, `> 15 km/h` speed+dwell form lock, `FMQR1|<trip_id>|<seq>|<nonce_hex>|<hmac>` Challenge QR signed with cached `pod_session_secret`, `E1` re-shoot banner), `apps/api/src/{ssr/consignee-html.ts, routes/consignee.ts}` (`/c/track/:roToken`, `/c/pod/:actionToken`, `/c/pod/:actionToken/unlock` 2-step 6-digit HMAC Dock PIN via `unlock_pod_pin` + HttpOnly cookie, `/c/pod/:actionToken/receipt.pdf` via `@fleetmatch/reports`, 5-attempt lockout, arrival-extended `72h` expiry & `/api/v1/consignee/*`).
  * **Test:** `tests/unit/mobile-ui-logic.test.ts` (TypeScript typecheck + component behavior for speed lock, Offline Challenge QR generation, and `E1` banner state) & `tests/e2e/consignee-epod-offline.spec.ts` (Playwright asserting `< 18 KB` gzipped HTML response, `<= 3` taps `< 15s` Full/Shortage ePOD, `403 DOCK_PIN_LOCKED` after 5 wrong PINs, `403` using `roToken` on `/pod`, and Offline QR validation).
  * **Verify:** `pnpm --filter mobile-driver exec tsc --noEmit && pnpm vitest run tests/unit/mobile-ui-logic.test.ts && pnpm playwright test tests/e2e/consignee-epod-offline.spec.ts`

---

## Phase 6: Tri-Track Ledger, 3-Way Audit, `packages/reports` & Ops Screens (`US4`)

- [ ] **T017** Implement `packages/core-ledger`: ACID double-entry ledger, track/currency isolation, `+1/-1` polarity, `INFLIGHT -> COMMITTED`, reversing entries & `@`-prefixed `PA_ESCROW`/`OFF_ESCROW_UTR`/`WORKING_CAPITAL_ADVANCE` COA.
  * **Write:** `packages/core-ledger/{package.json, tsconfig.json, src/{index.ts, coa-bootstrap.ts, ledger-service.ts}}` (`coa-bootstrap` seeds canonical `@`-prefixed Platform singleton accounts + invokes `core_ledger.bootstrap_org_accounts` and `bootstrap_trip_accounts`; `ledger-service` invokes `SECURITY DEFINER` RPCs `post_balanced_entry`, `commit_inflight_entry`, `commit_pa_webhook_by_order` with `ORDER BY account_id FOR UPDATE`, zero `'SYSTEM'` bridge, and paired off-escrow advance offset helper).
  * **Test:** `tests/integration/ledger-tri-track.test.ts` (asserts `TRACK_COMMINGLING_VIOLATION` via `SECURITY DEFINER` verifier, `LEDGER_IMMUTABLE` on `UPDATE/DELETE`, negative liability rejection, currency mismatch block, and advance paired offset without touching `PA_ESCROW`).
  * **Verify:** `pnpm vitest run tests/integration/ledger-tri-track.test.ts`

- [ ] **T018** Implement 3-Way Freight Audit, T+1 `PA_ESCROW` `Razorpay Route` batching, `OFF_ESCROW_UTR` matching, Disputes/Memos & `packages/reports` (`pdfkit` per-leg PDF + CSV export).
  * **Write:** `packages/core-ledger/src/{three-way-audit.ts, settlement-worker.ts, dispute-memo-service.ts}`, `packages/reports/{package.json, tsconfig.json, src/{index.ts, pdf-generator.ts, export-service.ts}}`, `apps/api/src/routes/{settlements.ts, webhooks-pa.ts, reports.ts}` (`GET /settlements`, `GET /settlements/batches`, `POST /settlements/:id/escrow/intent`, `/settlements/:id/invoices`, `/settlements/:id/audit`, `/settlements/:id/utr`, `/settlements/:id/advances`, `/trips/:id/disputes`, `/webhooks/pa` w/ `X-Razorpay-Signature`, `/reports/exports`).
  * **Test:** `tests/integration/three-way-audit-settlement.test.ts` (asserts `PA_ESCROW` vs `OFF_ESCROW_UTR` flows, `72h` consignee non-response Ops `E3` release, differential memos, `INFLIGHT` PA capture crash recovery, and `pdfkit` role redaction).
  * **Verify:** `pnpm vitest run tests/integration/three-way-audit-settlement.test.ts`

- [ ] **T019** Implement Carrier Payouts (`S09`) and Ops Control Tower / Disputes / 4-Way Recon (`S16`–`S17`) in `apps/web`.
  * **Write:** `apps/web/src/app/{(fleet)/fleet/payouts/page.tsx, (ops)/ops/{tower-disputes,recon}/page.tsx}`, `apps/api/src/routes/ops.ts` (`GET /ops/quarantine`, `GET /ops/disputes`, `POST /ops/trips/:id/e3-release`, `POST /ops/payee-accounts/:id/approve`).
  * **Test:** `tests/e2e/ops-dispute-recon.spec.ts` (Playwright verifying Ops dispute holdback, `E1` quarantine resolution, `48h` bank-change approval UI, and non-Ops `'PLATFORM'` `403` isolation).
  * **Verify:** `pnpm playwright test tests/e2e/ops-dispute-recon.spec.ts`

---

## Phase 7: Hourly 4-Way Recon, Cross-Role Canary, Chaos & Synthetic Verification (`US5`)

- [ ] **T020** Implement Hourly 4-Way Financial Reconciliation Cron + Dead-Man's Switch + `/api/v1/recon/status`.
  * **Write:** `packages/core-ledger/src/recon-job.ts` (compares Sources 1–4; calculates `escrow_drift_minor = source3 - source2` over `held + pa_payable + pa_payout_pending + pa_clearing_tds + pa_clearing_gst + pa_commission_unswept`; sentinel pre-first-run `dead_man_age_seconds = 999999`), `apps/api/src/routes/recon.ts`.
  * **Test:** `tests/integration/recon-monitors.test.ts` (catches `1`-paisa payable deficit, triggers dead-man alert `> 4200s`, verifies `403` to non-Ops roles).
  * **Verify:** `pnpm vitest run tests/integration/recon-monitors.test.ts`

- [ ] **T021** Implement Cross-Role Margin & PII Confidentiality Canary across API, mobile sync, SSR Consignee HTML, `pdfkit`, and CSV exports.
  * **Write:** `tests/security/cross-role-margin-canary.test.ts`.
  * **Verify:** `pnpm vitest run tests/security/cross-role-margin-canary.test.ts`

- [ ] **T022** Implement Phase 1 Chaos & Synthetic E2E Verification Suite (`SC-003`, `Article IV #6`).
  * **Write:** `tests/synthetic/trip-canary.test.ts`, `tests/chaos/cas-load.k6.js` (`1,000` requests across `200` concurrent VUs), `tests/chaos/boss-sigkill.test.ts`, `tests/chaos/pa-ledger-rollback.test.ts`.
  * **Verify:** `k6 run tests/chaos/cas-load.k6.js && pnpm vitest run tests/synthetic/trip-canary.test.ts tests/chaos/boss-sigkill.test.ts tests/chaos/pa-ledger-rollback.test.ts`
