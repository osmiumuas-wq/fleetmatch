// Test harness: in-memory PostgreSQL (PGlite), real Fastify app, background work flushed explicitly.

import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.ts';
import { drainOutbox } from '../src/platform/events.ts';
import { runDueJobs } from '../src/platform/jobs.ts';
import { S } from '../src/platform/services.ts';

export let app: FastifyInstance;

export async function startApp() {
  app = await buildApp({ config: { databaseUrl: 'memory://', workers: false, seedDemo: false, simulator: false, logLevel: 'silent', exposeDevSecrets: true } });
  return app;
}

export async function stopApp() {
  await app?.close();
}

export async function flush(rounds = 12) {
  for (let i = 0; i < rounds; i++) {
    const n = (await runDueJobs(200)) + (await drainOutbox());
    if (!n) break;
  }
}

export interface Res<T = any> {
  status: number;
  body: T;
  headers: Record<string, unknown>;
}

export function client(token?: string) {
  const call = async <T = any>(method: string, url: string, payload?: unknown, headers: Record<string, string> = {}): Promise<Res<T>> => {
    const r = await app.inject({ method: method as 'GET', url, payload: payload as object | undefined, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers } });
    let body: unknown = r.body;
    try {
      body = r.json();
    } catch {
      /* non-JSON */
    }
    return { status: r.statusCode, body: body as T, headers: r.headers as Record<string, unknown> };
  };
  return {
    get: <T = any>(url: string) => call<T>('GET', url),
    post: <T = any>(url: string, payload?: unknown, headers?: Record<string, string>) => call<T>('POST', url, payload ?? {}, headers),
    patch: <T = any>(url: string, payload?: unknown) => call<T>('PATCH', url, payload ?? {}),
    put: <T = any>(url: string, payload?: unknown) => call<T>('PUT', url, payload ?? {}),
    del: <T = any>(url: string) => call<T>('DELETE', url),
    raw: call,
  };
}

let n = 0;
export async function signup(orgType: 'SHIPPER' | 'CARRIER' | 'BROKER' | 'PARTNER', name?: string) {
  n++;
  const email = `${orgType.toLowerCase()}${n}-${Date.now()}@test.in`;
  const r = await client().post('/api/v1/auth/signup', { orgType, orgName: name ?? `${orgType} Org ${n}`, name: `User ${n}`, email, password: 'password123', placeCode: 'MAA' });
  if (r.status !== 201) throw new Error(`signup failed: ${JSON.stringify(r.body)}`);
  const api = client(r.body.token);
  const me = (await api.get('/api/v1/auth/me')).body;
  return { token: r.body.token as string, api, orgId: me.org.id as string, email };
}

export async function platformAdmin() {
  // The platform org exists from bootstrap; attach an admin user directly.
  const { createUser, addMembership } = await import('../src/platform/auth.ts');
  const email = `ops${Date.now()}@fleetmatch.test`;
  await S.db.system(async (sql) => {
    const uid = await createUser(sql, { name: 'Ops Admin', email, password: 'password123' });
    await addMembership(sql, S.platformOrgId, uid, 'ADMIN');
  });
  const r = await client().post('/api/v1/auth/login', { email, password: 'password123' });
  return client(r.body.token);
}

let reg = 1000;
export async function carrierWithFleet(opts: { classCode?: string; trucks?: number; paKyc?: boolean; payee?: boolean } = {}) {
  const c = await signup('CARRIER');
  const cls = opts.classCode ?? 'MCV_22FT';
  const vehicles: string[] = [];
  const drivers: string[] = [];
  const driverPhones: string[] = [];
  const far = new Date(Date.now() + 400 * 86400_000).toISOString().slice(0, 10);
  for (let i = 0; i < (opts.trucks ?? 2); i++) {
    // Capture before any await: helpers run concurrently in the race test.
    const my = ++reg;
    const v = await c.api.post('/api/v1/fleet/vehicles', {
      registrationNo: `TN09ZZ${my}`,
      vehicleClass: cls,
      documents: ['VEHICLE_RC', 'VEHICLE_INSURANCE', 'VEHICLE_FITNESS', 'VEHICLE_PERMIT', 'VEHICLE_PUC'].map((type) => ({ type, validTo: far })),
    });
    if (v.status !== 201) throw new Error(`vehicle: ${JSON.stringify(v.body)}`);
    vehicles.push(v.body.id);
    const phone = `+9198${String(my).padStart(8, '0')}`;
    const d = await c.api.post('/api/v1/fleet/drivers', { name: `Driver ${my}`, phone, dlNumber: `TN09DL${my}0000`, dlValidTo: far });
    if (d.status !== 201) throw new Error(`driver: ${JSON.stringify(d.body)}`);
    drivers.push(d.body.id);
    driverPhones.push(phone);
  }
  await S.db.system(async (sql) => {
    await sql.query(`UPDATE core.orgs SET kyc_status = 'VERIFIED', settings = settings || $2::jsonb WHERE id = $1`, [c.orgId, JSON.stringify({ panVerified: true, paKycVerified: opts.paKyc ?? true, tdsCategory: 'COMPANY' })]);
    if (opts.payee !== false) {
      await sql.query(`INSERT INTO ledger.payee_accounts (org_id, holder_name, ifsc, account_last4, penny_drop_status) VALUES ($1, 'CARRIER', 'HDFC0001234', '4321', 'VERIFIED')`, [c.orgId]);
      await sql.query(`UPDATE ledger.payee_accounts SET status = 'ACTIVE', cooldown_until = now() - interval '1 day', approved_at = now() - interval '1 day' WHERE org_id = $1`, [c.orgId]);
    }
  });
  return { ...c, vehicles, drivers, driverPhones };
}

export async function driverLogin(phone: string) {
  const otp = await client().post('/api/v1/auth/otp/request', { phone });
  if (otp.status !== 200) throw new Error(`otp: ${JSON.stringify(otp.body)}`);
  const login = await client().post('/api/v1/auth/otp/verify', { phone, code: otp.body.devCode });
  if (login.status !== 200) throw new Error(`otp verify: ${JSON.stringify(login.body)}`);
  return client(login.body.token);
}

export function shipmentBody(over: Record<string, unknown> = {}) {
  return {
    origin: { placeCode: 'MAA' },
    destination: { placeCode: 'BLR' },
    pickupFrom: new Date(Date.now() + 3 * 3_600_000).toISOString(),
    pickupTo: new Date(Date.now() + 9 * 3_600_000).toISOString(),
    vehicleClass: 'MCV_22FT',
    weightKg: 8000,
    packages: 100,
    cargoType: 'FMCG',
    commodity: 'Biscuits',
    cargoValueMinor: 20_000_000,
    consignee: { name: 'Dock Manager', phone: '+919876500000' },
    ...over,
  };
}

export async function bookOpenTender(shipper: { api: ReturnType<typeof client> }, over: Record<string, unknown> = {}) {
  const r = await shipper.api.post('/api/v1/shipments', shipmentBody(over));
  if (r.status !== 201) throw new Error(`book: ${JSON.stringify(r.body)}`);
  const shipmentId = r.body.ids[0] as string;
  const tender = (await S.db.query<{ id: string }>(`SELECT id FROM freight.tenders WHERE shipment_id = $1`, [shipmentId]))[0]!;
  return { shipmentId, tenderId: tender.id };
}
