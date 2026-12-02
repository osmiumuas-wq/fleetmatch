// Security gates (constitution Article IV): catalog audit, tenant isolation, commercial confidentiality (P7),
// immutability (P5/P6) and fail-closed tenant context.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { S } from '../src/platform/services.ts';
import { bookOpenTender, carrierWithFleet, driverLogin, flush, platformAdmin, signup, startApp, stopApp } from './helpers.ts';

beforeAll(startApp);
afterAll(stopApp);

const TENANT_SCHEMAS = ['core', 'fleet', 'trust', 'freight', 'exec', 'compliance', 'ledger', 'market', 'care', 'risk', 'intel', 'support', 'toll', 'exim'];
// Reference data intentionally readable by every tenant (no personal or commercial data).
const PUBLIC_TABLES = new Set(['core.feature_flags', 'compliance.tax_rule_snapshots', 'intel.rate_index', 'intel.forecasts', 'exec.road_reports', 'compliance.regulatory_updates', 'intel.fuel_prices', 'intel.city_restrictions']);

describe('database security catalog audit', () => {
  it('every table readable by fm_app has row-level security enabled and forced (or is public reference data)', async () => {
    const rows = await S.db.query<{ schema: string; name: string; rls: boolean; force: boolean; can_select: boolean }>(
      `SELECT n.nspname AS schema, c.relname AS name, c.relrowsecurity AS rls, c.relforcerowsecurity AS force,
              has_table_privilege('fm_app', c.oid, 'SELECT') AS can_select
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r' AND NOT c.relispartition AND n.nspname = ANY($1)`,
      [TENANT_SCHEMAS],
    );
    const offenders = rows.filter((r) => r.can_select && !(r.rls && r.force) && !PUBLIC_TABLES.has(`${r.schema}.${r.name}`)).map((r) => `${r.schema}.${r.name}`);
    expect(offenders).toEqual([]);
  });

  it('internal margins, PII vault, sessions and credentials are not reachable by the tenant role', async () => {
    for (const t of ['freight.quote_internals', 'freight.trip_margins', 'freight.tender_ceilings', 'trust.pii_vault', 'trust.pii_keys', 'core.sessions', 'core.users', 'core.otp_challenges', 'exec.share_tokens', 'risk.signals']) {
      const r = await S.db.query<{ ok: boolean }>(`SELECT has_table_privilege('fm_app', $1, 'SELECT') AS ok`, [t]);
      expect(r[0]!.ok, t).toBe(false);
    }
  });

  it('the tenant role cannot bypass RLS', async () => {
    const r = await S.db.query<{ rolbypassrls: boolean; rolsuper: boolean }>(`SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'fm_app'`);
    expect(r[0]).toEqual({ rolbypassrls: false, rolsuper: false });
  });

  it('a transaction without tenant context fails closed', async () => {
    await expect(S.db.tx({ orgId: '', orgType: 'SHIPPER' }, (sql) => sql.query('SELECT 1'))).rejects.toThrow(/RLS_CONTEXT_MISSING/);
  });
});

describe('tenant isolation & commercial confidentiality (P7)', () => {
  it('shippers cannot read each other’s shipments; carriers never see shipper price; shippers never see carrier payout', async () => {
    const a = await signup('SHIPPER');
    const b = await signup('SHIPPER');
    const { shipmentId, tenderId } = await bookOpenTender(a);
    expect((await b.api.get(`/api/v1/shipments/${shipmentId}`)).status).toBe(404);

    const shipperPrice = (await a.api.get(`/api/v1/shipments/${shipmentId}`)).body.price_minor as number;
    const carrier = await carrierWithFleet();
    const board = await carrier.api.get('/api/v1/loadboard');
    const card = board.body.items.find((i: { id: string }) => i.id === tenderId);
    expect(card).toBeTruthy();
    expect(JSON.stringify(card)).not.toContain(String(shipperPrice));
    const payout = card.offer.payoutMinor as number;
    expect(payout).toBeLessThan(shipperPrice);

    // Shipper-side views of the tender never include the carrier offer.
    const asShipper = await S.db.tx({ orgId: a.orgId, orgType: 'SHIPPER' }, (sql) => sql.query(`SELECT * FROM freight.tender_offers WHERE tender_id = $1`, [tenderId]));
    expect(asShipper).toEqual([]);

    const award = await carrier.api.post(`/api/v1/tenders/${tenderId}/accept`, { vehicleId: carrier.vehicles[0], driverId: carrier.drivers[0] });
    expect(award.status).toBe(200);
    await flush();
    const tripId = award.body.tripId;

    const shipperView = (await a.api.get(`/api/v1/trips/${tripId}`)).body;
    const carrierView = (await carrier.api.get(`/api/v1/trips/${tripId}`)).body;
    expect(shipperView.commercial.access).toBe('OWN_LEG');
    expect(shipperView.commercial.leg.leg).toBe('SHIPPER_PLATFORM');
    expect(JSON.stringify(shipperView)).not.toContain(`"amount_minor":${payout}`);
    expect(carrierView.commercial.leg.leg).toBe('PLATFORM_CARRIER');
    expect(JSON.stringify(carrierView)).not.toContain(`"amount_minor":${shipperPrice}`);

    // An unrelated shipper cannot see the trip at all.
    expect((await b.api.get(`/api/v1/trips/${tripId}`)).status).toBe(404);

    // The platform sees both legs.
    const ops = await platformAdmin();
    const opsView = (await ops.get(`/api/v1/trips/${tripId}`)).body;
    expect(opsView.commercial.legs).toHaveLength(2);
  });

  it('the driver app view of a trip is commercially redacted', async () => {
    const shipper = await signup('SHIPPER');
    const carrier = await carrierWithFleet();
    const { tenderId } = await bookOpenTender(shipper);
    const award = await carrier.api.post(`/api/v1/tenders/${tenderId}/accept`, { vehicleId: carrier.vehicles[0], driverId: carrier.drivers[0] });
    await flush();
    const driver = await driverLogin(carrier.driverPhones[0]!);
    const view = await driver.get(`/api/v1/trips/${award.body.tripId}`);
    expect(view.status).toBe(200);
    expect(view.body.commercial).toEqual({ access: 'REDACTED_ROLE_SCOPE' });
    expect(view.body.invoices).toEqual([]);
    const sync = await driver.get('/api/v1/driver/assignments');
    expect(JSON.stringify(sync.body)).not.toMatch(/amount_minor|payout|price_minor/);
  });

  it('non-platform users cannot reach operations endpoints', async () => {
    const s = await signup('SHIPPER');
    for (const url of ['/api/v1/ops/tower', '/api/v1/recon/status', '/api/v1/ops/risk', '/api/v1/intel/bi']) {
      expect((await s.api.get(url)).status, url).toBe(403);
    }
  });

  it('a payout bank change locks payouts for 48 hours (BEC defence)', async () => {
    const carrier = await carrierWithFleet({ payee: false });
    const r = await carrier.api.post('/api/v1/payee-accounts', { holderName: 'New Holder', ifsc: 'SBIN0001234', accountNumber: '123456789012' });
    expect(r.status).toBe(201);
    expect(new Date(r.body.cooldownUntil).getTime()).toBeGreaterThan(Date.now() + 47 * 3_600_000);
    const row = (await S.db.query<{ status: string }>(`SELECT status FROM ledger.payee_accounts WHERE id = $1`, [r.body.id]))[0]!;
    expect(row.status).toBe('COOLDOWN');
  });
});

describe('append-only records', () => {
  it('audit log is hash-chained and immutable', async () => {
    await signup('SHIPPER'); // guarantees audit rows exist
    await expect(S.db.system((sql) => sql.query(`UPDATE core.audit_log SET action = 'tampered'`))).rejects.toThrow(/IMMUTABLE_RECORD/);
    await expect(S.db.system((sql) => sql.query(`DELETE FROM core.audit_log`))).rejects.toThrow(/IMMUTABLE_RECORD/);
    await expect(S.db.system((sql) => sql.query(`TRUNCATE core.audit_log`))).rejects.toThrow(/IMMUTABLE_RECORD/);
    const v = await S.db.query<{ checked: number; first_broken: number | null }>(`SELECT * FROM core.verify_audit_chain()`);
    expect(v[0]!.checked).toBeGreaterThan(0);
    expect(v[0]!.first_broken).toBeNull();
  });

  it('ledger rejects unbalanced, cross-track, overdrawn and mutated postings', async () => {
    const { postEntry, ACC } = await import('../src/modules/ledger.ts');
    await expect(S.db.system((sql) => postEntry(sql, { track: 'PA_ESCROW', kind: 'TEST', description: 'unbalanced', postings: [{ code: ACC.escrowOmnibus, direction: 'D', amountMinor: 100 }, { code: ACC.paTds, direction: 'C', amountMinor: 90 }] }))).rejects.toThrow(/LEDGER_UNBALANCED/);
    await expect(S.db.system((sql) => postEntry(sql, { track: 'PA_ESCROW', kind: 'TEST', description: 'mixed', postings: [{ code: ACC.advPool, direction: 'D', amountMinor: 100 }, { code: ACC.paTds, direction: 'C', amountMinor: 100 }] }))).rejects.toThrow(/TRACK_COMMINGLING_VIOLATION/);
    await expect(S.db.system((sql) => postEntry(sql, { track: 'PA_ESCROW', kind: 'TEST', description: 'overdraw', postings: [{ code: ACC.paTds, direction: 'D', amountMinor: 1 }, { code: ACC.escrowOmnibus, direction: 'C', amountMinor: 1 }] }))).rejects.toThrow(/accounts_non_negative/);
    // A valid entry commits and moves balances; afterwards its rows cannot be edited or removed.
    const ok = await S.db.system((sql) => postEntry(sql, { track: 'WORKING_CAPITAL_ADVANCE', kind: 'TEST', description: 'valid', postings: [{ code: ACC.advPool, direction: 'D', amountMinor: 500 }, { code: ACC.advCapital, direction: 'C', amountMinor: 500 }] }));
    expect(ok.replayed).toBe(false);
    await expect(S.db.system((sql) => sql.query(`DELETE FROM ledger.postings WHERE entry_id = $1`, [ok.id]))).rejects.toThrow(/IMMUTABLE_RECORD/);
    await expect(S.db.system((sql) => sql.query(`UPDATE ledger.entries SET description = 'edited' WHERE id = $1`, [ok.id]))).rejects.toThrow(/LEDGER_IMMUTABLE/);
    await expect(S.db.system((sql) => sql.query(`TRUNCATE ledger.postings`))).rejects.toThrow(/IMMUTABLE_RECORD/);
  });
});
