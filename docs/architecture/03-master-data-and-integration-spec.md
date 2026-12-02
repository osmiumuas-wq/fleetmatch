# FleetMatch — Master Data & Integration Specification

* **Document Role:** Constitutional Document 3 of 5 ([Constitutional Master Index](../../concepts_brief.md#3-canonical-reference-links))
* **Version:** `1.2.0` | **Date:** `2026-11-30`
* **Governing Constitution:** [constitution.md](../../.specify/memory/constitution.md)

---

## 1. Problem Statement, Goals, Alternatives & Limits

### 1.1 Problem Statement
Connecting government APIs (`ULIP`, `NIC EWB`), RBI-regulated escrow settlement, offline mobile captures, and broker chains inside a shared relational database risks cross-tenant rate snooping (`P7`), accounting drift under row locks, `PgBouncer` stale-GUC leaks, and broken partition maintenance.

### 1.2 Goals & Non-Goals
* **Goals:** Freeze exact PG17 schema ownership (`9` Phase 1 schemas), unambiguous Double-Entry Chart of Accounts sign rules, `4` pure external TypeScript ports, canonical `entry_hash`/`Ed25519` crypto specs, OTel scrubber allowlists, and a `< 3.0 GB` local Docker profile (`DEC-001`..`DEC-015`).
* **Non-Goals:** Deploying PG account sharding, nightly DuckDB Parquet ETL, `PowerSync`, `Temporal`, `Kafka`, or `ClickHouse` in Phase 1.

### 1.3 Alternatives Considered & Operational Limits
* **Exposing `LedgerPort(tx: DbTx, ...)` in `packages/ports`:** Rejected (`Zoom-Out` audit) because future external ledgers (`Blnk`, `TigerBeetle`) cannot participate in an in-flight PostgreSQL `DbTx`. `packages/core-ledger` exports clean ACID methods (`postBalancedEntry`, `commitInflightEntry`, `reverseEntry`) inside the monolith until Article III triggers a dual-write outbox cutover.
* **Storing `domain_outbox` at Level 3 (`core_exec`):** Rejected because Level 0–2 modules (`core_pii`, `div_freight`, `div_compliance`) and Level 3 `core_ledger` require atomic in-transaction event emission without inverting the DAG (`DEC-002`). Placing `domain_outbox` + `outbox_dlq` inside Level 0 `core_auth` lets all modules publish downward legally.
* **Daily Partitioning w/ `DEFAULT` Partition on GPS/Outbox:** Rejected; `telemetry.telemetry_pings` pre-creates monthly partitions (`+60d` ahead via `pg-boss`) with no `DEFAULT` partition, sorting out timestamps `> now() + 5 min` into `telemetry.telemetry_quarantine` pre-insert (PG routes partitions before `BEFORE INSERT` triggers fire).
* **Operational Limits:** All PG connections use `lock_timeout = '2000ms'`; `pg-boss 10` runs polling mode on its dedicated non-PgBouncer session pool so `PgBouncer` transaction pooling (`prepare: false`) never breaks listeners.

---

## 2. Canonical Data Architecture & Downward DAG (`DEC-002`, `DEC-007`, `DEC-008`)

FleetMatch runs on **PostgreSQL 17.2 + PostGIS 3.5** behind `PgBouncer` (`pool_mode = transaction`, `prepare: false`). Non-superuser role `fleetmatch_api` (`IN ROLE app_runtime`) evaluates `FORCE ROW LEVEL SECURITY` via `core_auth.require_tenant_id()` (`22023` fail-loud on empty/unset `app.tenant_id`).

```mermaid
flowchart BT
    L3_EXEC["Level 3: core_exec (Trips, Participants, Leases, Evidence)"] --> L2_FREIGHT["Level 2: div_freight (Orders, Quotes, Carrier Offers, Tenders, Envelopes, Margins, Memos)"]
    L3_EXEC --> L2_COMP["Level 2: div_compliance (Tax Snapshots, TDS FY, Clearances, EWB)"]
    L3_TEL["Level 3: telemetry (Pings, Positions, Quarantine)"] --> L3_EXEC
    L3_LEDGER["Level 3: core_ledger (Accounts, Entries, Postings, Invoices, 3-Way Audit, Payouts, UTR, Disputes, Recon)"] --> L3_EXEC
    L3_LEDGER --> L2_FREIGHT
    L3_LEDGER --> L2_COMP
    L2_FREIGHT --> L1_FLEET["Level 1: div_fleet (Profiles, Vehicles, Drivers, Payee Accounts)"]
    L2_COMP --> L1_TRUST["Level 1: div_trust (Credentials, Consent, E1 Quarantine)"]
    L2_COMP --> L0_AUTH
    L1_FLEET --> L0_PII["Level 0: core_pii (Per-Tier DEKs & pii_vault)"]
    L1_TRUST --> L0_PII
    L3_EXEC --> L0_AUTH["Level 0: core_auth (Better-Auth, Orgs, Sessions, Idempotency, Flags, domain_outbox, outbox_dlq)"]
    L3_LEDGER --> L0_AUTH
    L2_FREIGHT --> L0_AUTH
```
*(Compile/call dependency arrows point strictly downward Level `3 -> 2 -> 1 -> 0`.)*

### 2.1 Commercial & PII Confidentiality Isolation (`P7`)
1. **`core_exec` (`execution_graph`) & `telemetry`:** Zero freight prices, zero commissions, zero raw PII. Shared reads use `core_exec.is_trip_participant(trip_id)` (`STABLE SECURITY DEFINER`). Unauthenticated consignee `/c/track/:roToken` & `/c/pod/:actionToken` SSR routes invoke dedicated `SECURITY DEFINER` RPCs (`lookup_trip_by_ro_token`, `lookup_trip_by_pod_token`, `verify_and_consume_pod`).
2. **`div_freight` Carrier Offer / Shipper Quote / Internal Margin Split:**
   * `div_freight.quotes`: Shipper-only view (`gross_shipper_minor` only; unseen by Carriers).
   * `div_freight.quote_carrier_offers`: Carrier-visible net offer (`carrier_payable_minor`, `settlement_track`, `quote_lock_id`, `quote_lock_expires_at` — zero `gross_shipper_minor` or `platform_fee_minor`).
   * `div_freight.commercial_envelopes`: Bilateral rate for that leg only (`FOR SELECT` shared w/ `counterparty_org_id`, `FOR INSERT`/`UPDATE` strictly `tenant_id`).
   * `div_freight.envelope_internal_margins`: Stores `platform_fee_minor` & `estimated_cogs_minor` with **`REVOKE ALL` from `app_runtime`** (`INSERT` solely via `div_freight.record_internal_margin()` `SECURITY DEFINER` RPC).

### 2.2 Double-Entry Ledger Polarity & Chart of Accounts (`DEC-004`, `DEC-005`)
Every posting uses `BIGINT` minor units, matching `currency_code` + `minor_unit_exponent` across `journal_entries`, `postings`, and `accounts`, sorted `ORDER BY account_id FOR UPDATE` locking, and immutability triggers (`BEFORE UPDATE/DELETE` aborts; committed reversals insert a balanced reversing entry with `reverses_entry_id`). `verify_entry_on_commit()` runs `SECURITY DEFINER` checking `matched_accounts = leg_count` (`>= 2`).
* **Sign Polarity Convention:** `+1` (Credit) increases Liability/Payable/Tax/Commission balances (`allow_negative = false`, enforced non-negative); `-1` (Debit) increases Control Asset/Receivable balances (`allow_negative = true`, magnitude = `ABS(posted_balance_minor)`). Zero `'SYSTEM'` track bridge exists.

| Account Namespace | Settlement Track | Polarity (`allow_negative`) | Purpose & Locking Rule |
| :--- | :--- | :---: | :--- |
| `@shipper:<org_id>:pa_receivable` | `PA_ESCROW` | Asset (`true`) | Shipper escrow receivable control |
| `@escrow:pa_omnibus` | `PA_ESCROW` | Asset (`true`) | Mirror of `Razorpay Route` Escrow pool (`ABS(posted_balance_minor)` matches bank) |
| `@escrow:trips:<trip_id>:held` | `PA_ESCROW` | Liability (`false`) | Per-trip inflight escrow hold (`pending_debit_minor` guards payout race) |
| `@carrier:<org_id>:pa_payable` | `PA_ESCROW` | Liability (`false`) | Cleared carrier balance awaiting T+1 `payout_batches` sweep |
| `@carrier:<org_id>:pa_payout_pending` | `PA_ESCROW` | Liability (`false`) | Staged T+1 PA payouts awaiting bank UTR settlement |
| `@platform:pa_commission_unswept` | `PA_ESCROW` | Liability (`false`) | Net platform fee earned inside PA Escrow before sweep |
| `@clearing:pa_escrow:tds` / `:gst` | `PA_ESCROW` | Liability (`false`) | `Sec 393/397` TDS & GTA/Platform GST inside PA Escrow |
| `@shipper:<org_id>:off_receivable` | `OFF_ESCROW_UTR` | Asset (`true`) | Shipper direct invoice balance tracking |
| `@off_escrow:trips:<trip_id>` | `OFF_ESCROW_UTR` | Asset (`true`) | Direct trip settlement control account (`0` PA touch) |
| `@off_escrow:carrier:<org_id>:payable` | `OFF_ESCROW_UTR` | Liability (`false`) | Tracked carrier receivable pending shipper UTR confirmation |
| `@off_escrow:advance_recovery_memo` | `OFF_ESCROW_UTR` | Liability (`false`) | Credit-memo counterpart for settling working-capital advance offsets |
| `@clearing:off_escrow:tds` / `:gst` | `OFF_ESCROW_UTR` | Liability (`false`) | Tax tracking mirror for off-escrow UTR trips |
| `@advance:platform_funding_pool` | `WORKING_CAPITAL_ADVANCE` | Asset (`true`) | Segregated non-escrow working-capital advance pool |
| `@advance:trips:<trip_id>` | `WORKING_CAPITAL_ADVANCE` | Liability (`false`) | Trip-level diesel/bata advance obligation |
| `@advance:offset_cleared` | `WORKING_CAPITAL_ADVANCE` | Asset (`true`) | Contra-clearing account when advance settles via paired off-escrow memo |

* **Escrow Coverage Formula (`P1`):** `PA_Escrow_Balance >= SUM(@escrow:trips:*:held + @carrier:*:pa_payable + @carrier:*:pa_payout_pending + @clearing:pa_escrow:tds + @clearing:pa_escrow:gst + @platform:pa_commission_unswept)`.

---

## 3. Typed Phase 1 External Port Interfaces (`packages/ports/`)

Exactly 4 external-provider port interfaces sit in `packages/ports` (`core_ledger` runs synchronously in-process until Article III shadow cutover):

```typescript
export interface PaymentRailAdapter {
  verifySubMerchantCpv(carrierOrgId: string): Promise<{ verified: boolean; paSubMerchantId?: string; checkedAtUtc: string }>;
  createEscrowOrderIntent(input: { tripId: string; amountMinor: bigint; currencyCode: string; idempotencyKey: string }): Promise<{ paOrderId: string }>;
  executeBatchPayouts(batchId: string, transfers: ReadonlyArray<{ paSubMerchantId: string; amountMinor: bigint; transferRef: string }>): Promise<{ batchRef: string; status: 'SUBMITTED' | 'FAILED' }>;
  fetchEscrowBalanceAndStatement(asOfUtc: string): Promise<{ escrowBalanceMinor: bigint; statementDigest: string }>;
  verifyWebhookSignature(rawBody: string, signatureHeader: string): boolean;
}

export interface MapsRoutingProvider {
  autocomplete(query: string): Promise<ReadonlyArray<{ label: string; lat: number; lon: number }>>;
  computeRoute(input: { originLat: number; originLon: number; destLat: number; destLon: number; vehicleClass: string }): Promise<{
    distanceMeters: number; durationSeconds: number; provider: 'MAPPLS' | 'POSTGIS_FALLBACK'; isFallback: boolean;
  }>;
}

export interface ComplianceGspAdapter {
  verifyVehicleVahan(regNo: string): Promise<{ status: 'VERIFIED' | 'EXPIRED' | 'UNAVAILABLE'; fitUpto?: string; insuranceUpto?: string; rawHash: string }>;
  verifyDriverSarathi(dlNo: string, dobIso: string): Promise<{ status: 'VERIFIED' | 'EXPIRED' | 'UNAVAILABLE'; validTo?: string; hazmatEndorsed: boolean; rawHash: string }>;
  stageEwbPartA(payload: { orderId: string; hsnCode: string; taxableMinor: bigint; fromGstin: string; toGstin?: string; flagConfigHash: string }): Promise<{ ewbNumber: string; stagedAtUtc: string }>;
  updateEwbPartB(input: { ewbNumber: string; vehicleNo: string; reasonCode: string }): Promise<{ activeUntilUtc: string; gspTxId: string }>;
}

export interface MediaStoragePort {
  createPresignedPut(input: { objectKey: string; contentType: string; sha256Hex: string; maxBytes: number; expiresSec: number }): Promise<{ uploadUrl: string }>;
  createPresignedGet(input: { objectKey: string; expiresSec: number }): Promise<{ downloadUrl: string }>;
  getObjectSha256(objectKey: string): Promise<{ exists: boolean; sha256Hex: string; sizeBytes: number }>;
  deleteObjects(objectKeys: ReadonlyArray<string>): Promise<void>;
}
```

---

## 4. Cryptographic Evidence Protocol, API Contracts & Observability

### 4.1 Mobile SQLite Evidence Hash Chain & Signature Spec (`DEC-009`)
* **Genesis `prev_chain_hash` (`seq = 1` per `device_session_seq`):** `SHA256_LOWER_HEX("GENESIS:" + trip_id + ":" + device_session_seq + ":" + fencing_token)`.
* **`entry_hash` Preimage:** Lowercase SHA-256 hex digest of UTF-8:
  `trip_id + "|" + device_session_seq + "|" + seq + "|" + fencing_token + "|" + event_type + "|" + payload_schema_version + "|" + created_utc + "|" + COALESCE(media_sha256, "") + "|" + canonical_payload_blob + "|" + prev_chain_hash`
  where `canonical_payload_blob` uses deterministic JCS (`RFC 8785`) string serialization preserved identically in PostgreSQL `text` (never mutated via `jsonb`).
* **`device_signature`:** Base64 `Ed25519` signature over the raw 32-byte `entry_hash` digest verified against `div_fleet.drivers.device_pubkey_ed25519`.
* **Offline Challenge QR (`S13` / `S15`):** Payload `"FMQR1|" + trip_id + "|" + seq + "|" + nonce_hex + "|" + HMAC_SHA256(pod_session_secret, trip_id + "|" + seq + "|" + nonce_hex)`.

### 4.2 Canonical Outbox Envelope (`core_auth.domain_outbox`) & Scrubber
`core_auth.domain_outbox` stores `(event_id, event_type, schema_version, tenant_id, partition_key, entity_seq, traceparent, tracestate, root_trace_id, command_id, producer_module, payload)`—zero monetary amounts and zero raw PII allowed.

* **OTel Redacted Keys (`packages/observability`):** `/(pan|gstin|aadhaar|dl_no|dob|phone|mobile|email|bank_acct|ifsc|amount_minor|gross_shipper|carrier_payable|platform_fee|cogs|authorization|cookie|dock_pin)/i`.
* **Prometheus Allowlisted Metrics:** `fm_capacity_cas_attempts_total{outcome}`, `fm_rls_context_missing_total{entrypoint}`, `fm_pg_pool_stale_guc_detected_total`, `off_escrow_flow_touching_pa_escrow_total`, `recon_job_last_success_age_seconds`, `fm_recon_drift_minor{track}`, `fm_evidence_quarantine_backlog_age_seconds_max`, `fm_ewb_gsp_requests_total{provider, outcome}`, `fm_telemetry_skew_rejected_total`.

---

## 5. Phase 1 Local Developer Profile (`<= 3.0 GB RAM` / `< 4 GB` Total)

Pinned images in `infra/docker-compose.dev.yml` (`mock-server.ts` listens on `:4010` supporting fault-injection headers `X-Mock-Fault: ULIP_504 | GSP_503 | EWB_5002 | PA_CAPTURE_FAIL`):
1. `postgres` (`postgis/postgis:17-3.5-alpine` — `1,200 MB` limit)
2. `pgbouncer` (`edoburu/pgbouncer:v1.23.1-p1` w/ `userlist.txt` & `pool_mode = transaction` — `128 MB` limit)
3. `minio` (`minio/minio:RELEASE.2025-02-18T16-25-55Z` — `384 MB` limit)
4. `app-api` (`Node.js 24 LTS` Fastify Monolith + SSR Consignee + `pg-boss 10` polling worker — `1,024 MB` limit)
5. `mock-adapters` (Fastify deterministic mock server `:4010` — `256 MB` limit)
*(Host `apps/web` `next dev` runs separately on developer workstation within remaining `< 1 GB` headroom.)*
