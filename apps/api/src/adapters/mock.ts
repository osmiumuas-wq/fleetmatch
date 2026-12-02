// Deterministic development/test adapters. Production swaps these for Razorpay Route, Mappls/Valhalla,
// ULIP NAPIX + NIC EWB GSP, MSG91/Gupshup and S3 implementations of the same ports.

import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { createHmac } from 'node:crypto';
import { haversineKm, interpolate, roadKm, transitMinutes, vehicleClass, type LatLon } from '@fleetmatch/shared';
import { sha256Hex } from '../lib/crypto.ts';
import { S } from '../platform/services.ts';
import { faults, type Adapters, type ComplianceGsp, type ContainerTracking, type CustomsGateway, type Enforcement, type FastagIssuer, type MapsRouting, type Messaging, type PaymentRail, type Storage } from './ports.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const isoDate = (d: Date) => d.toISOString().slice(0, 10);

// ---------------------------------------------------------------- payments (PA escrow simulator)
// The simulated escrow bank balance lives in ledger.mock_bank so the 4-way reconciliation compares the
// ledger against an independent "external" statement, exactly as it would against Razorpay Route.
class MockPaymentRail implements PaymentRail {
  readonly name = 'mock-pa';
  private webhookSecret = 'mock-webhook-secret';

  private async bump(code: string, delta: number) {
    await S.db.query(
      `INSERT INTO ledger.mock_bank (code, balance_minor) VALUES ($1, $2)
       ON CONFLICT (code) DO UPDATE SET balance_minor = ledger.mock_bank.balance_minor + EXCLUDED.balance_minor, updated_at = now()`,
      [code, delta],
    );
  }

  async createCollection(input: { reference: string; amountMinor: number }) {
    // Instant UPI collect: captured immediately into the escrow account.
    await this.bump('PA_ESCROW', input.amountMinor);
    return { providerOrderId: `order_${input.reference}`, status: 'CAPTURED' as const, providerPaymentId: `pay_${sha256Hex(input.reference).slice(0, 14)}` };
  }

  async payout(input: { reference: string; amountMinor: number }) {
    if (faults.has('PA_PAYOUT_FAIL')) return { status: 'FAILED' as const, failureReason: 'BENEFICIARY_BANK_DOWN' };
    await this.bump('PA_ESCROW', -input.amountMinor);
    return { status: 'PAID' as const, utr: `UTR${Date.now().toString().slice(-8)}${sha256Hex(input.reference).slice(0, 4).toUpperCase()}` };
  }

  async transferOut(input: { reference: string; amountMinor: number }) {
    await this.bump('PA_ESCROW', -input.amountMinor);
    return { status: 'DONE' as const, ref: `TRF${sha256Hex(input.reference).slice(0, 10).toUpperCase()}` };
  }

  async escrowStatement() {
    const rows = await S.db.query<{ balance_minor: number }>(`SELECT balance_minor FROM ledger.mock_bank WHERE code = 'PA_ESCROW'`);
    return { balanceMinor: Number(rows[0]?.balance_minor ?? 0), asOf: new Date().toISOString() };
  }

  async pennyDrop(input: { ifsc: string; accountNumber: string; holderName: string }) {
    if (!/^[A-Z]{4}0[A-Z0-9]{6}$/.test(input.ifsc)) return { status: 'FAILED' as const };
    // Simulated bank name match: deterministic, high score unless the account number ends in 000.
    const mismatch = input.accountNumber.endsWith('000');
    return { status: mismatch ? ('NAME_MISMATCH' as const) : ('VERIFIED' as const), nameAtBank: mismatch ? 'UNKNOWN BENEFICIARY' : input.holderName.toUpperCase(), score: mismatch ? 32 : 96 };
  }

  async verifySubMerchant(orgId: string) {
    return { verified: true, subMerchantId: `acc_${orgId.replace(/-/g, '').slice(0, 14)}` };
  }

  verifyWebhookSignature(rawBody: string, signature: string) {
    const expected = createHmac('sha256', this.webhookSecret).update(rawBody).digest('hex');
    return expected === signature;
  }

  async health() {
    return { provider: this.name, status: faults.has('PA_PAYOUT_FAIL') ? ('DEGRADED' as const) : ('UP' as const) };
  }
}

// ---------------------------------------------------------------- maps (built-in great-circle router)
class BuiltinMaps implements MapsRouting {
  readonly name = 'builtin-haversine';
  async route(origin: LatLon, dest: LatLon, cls: string) {
    const distanceKm = roadKm(origin, dest);
    const v = vehicleClass(cls);
    // A gently curved path (offset midpoint) so map polylines look like roads, not rulers.
    const mid = interpolate(origin, dest, 0.5);
    const off = Math.min(0.6, haversineKm(origin, dest) / 900);
    const bend = { lat: mid.lat + off * (dest.lon - origin.lon > 0 ? 1 : -1) * 0.35, lon: mid.lon - off * 0.25 };
    const path: LatLon[] = [];
    for (let i = 0; i <= 24; i++) {
      const t = i / 24;
      const a = interpolate(origin, bend, t);
      const b = interpolate(bend, dest, t);
      path.push(interpolate(a, b, t));
    }
    return { distanceKm, durationMin: transitMinutes(distanceKm, v), provider: faults.has('MAPS_DOWN') ? 'fallback-haversine' : this.name, isFallback: faults.has('MAPS_DOWN'), path };
  }
  async health() {
    return { provider: this.name, status: faults.has('MAPS_DOWN') ? ('DEGRADED' as const) : ('UP' as const) };
  }
}

// ---------------------------------------------------------------- compliance registries (ULIP / NIC EWB simulator)
class MockGsp implements ComplianceGsp {
  readonly name = 'mock-ulip-gsp';

  async verifyVehicle(regNo: string, declared: Record<string, string | null> = {}) {
    const t0 = Date.now();
    await sleep(5);
    if (faults.has('ULIP_504')) return { status: 'UNAVAILABLE' as const, rawHash: '', latencyMs: Date.now() - t0 };
    const norm = regNo.toUpperCase().replace(/\s/g, '');
    if (!/^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{3,4}$/.test(norm)) return { status: 'NOT_FOUND' as const, rawHash: sha256Hex(norm), latencyMs: Date.now() - t0 };
    // The simulated registry confirms declared validity dates (a real VAHAN response is authoritative).
    const fallback = isoDate(new Date(Date.now() + 365 * 86400_000));
    const documents = {
      VEHICLE_RC: declared.VEHICLE_RC ?? fallback,
      VEHICLE_INSURANCE: declared.VEHICLE_INSURANCE ?? fallback,
      VEHICLE_FITNESS: declared.VEHICLE_FITNESS ?? fallback,
      VEHICLE_PERMIT: declared.VEHICLE_PERMIT ?? fallback,
      VEHICLE_PUC: declared.VEHICLE_PUC ?? fallback,
    };
    const today = isoDate(new Date());
    const expired = Object.values(documents).some((d) => d < today);
    return { status: expired ? ('EXPIRED' as const) : ('VERIFIED' as const), documents, rawHash: sha256Hex(`${norm}|${JSON.stringify(documents)}`), latencyMs: Date.now() - t0 };
  }

  async verifyDriver(dlNumber: string, declaredValidTo?: string | null) {
    const t0 = Date.now();
    await sleep(5);
    if (faults.has('ULIP_504')) return { status: 'UNAVAILABLE' as const, rawHash: '', latencyMs: Date.now() - t0 };
    const validTo = declaredValidTo ?? isoDate(new Date(Date.now() + 3 * 365 * 86400_000));
    const status = validTo < isoDate(new Date()) ? ('EXPIRED' as const) : ('VERIFIED' as const);
    return { status, validTo, hazmat: dlNumber.toUpperCase().includes('HZ'), rawHash: sha256Hex(`${dlNumber}|${validTo}`), latencyMs: Date.now() - t0 };
  }

  async verifyGstin(gstin: string) {
    if (faults.has('ULIP_504')) return { status: 'UNAVAILABLE' as const, rawHash: '' };
    const ok = /^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(gstin.toUpperCase());
    return { status: ok ? ('VERIFIED' as const) : ('NOT_FOUND' as const), stateCode: gstin.slice(0, 2), legalName: ok ? 'REGISTERED TAXPAYER' : undefined, rawHash: sha256Hex(gstin) };
  }

  async verifyPan(pan: string) {
    if (faults.has('ULIP_504')) return { status: 'UNAVAILABLE' as const, rawHash: '' };
    const ok = /^[A-Z]{5}\d{4}[A-Z]$/.test(pan.toUpperCase());
    return { status: ok ? ('VERIFIED' as const) : ('NOT_FOUND' as const), rawHash: sha256Hex(pan) };
  }

  async ewbGenerate(input: { reference: string; toGstin: string | null; shipToGstinMandatory: boolean }) {
    await sleep(5);
    if (faults.has('GSP_503')) return { ok: false as const, errorCode: 'GSP_503', retryable: true };
    // GSTN July 2026 advisory: Ship-To GSTIN validation (5002) is on hold and sits behind a feature flag.
    if (input.shipToGstinMandatory && (!input.toGstin || !/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(input.toGstin))) {
      return { ok: false as const, errorCode: 'EWB_5002_SHIPTO_GSTIN_INVALID', retryable: false };
    }
    if (faults.has('EWB_5002')) return { ok: false as const, errorCode: 'EWB_5002_SHIPTO_GSTIN_INVALID', retryable: false };
    const n = BigInt('0x' + sha256Hex(input.reference).slice(0, 12)) % 1_000_000_000_000n;
    return { ok: true as const, ewbNumber: n.toString().padStart(12, '1') };
  }

  async ewbUpdatePartB(input: { ewbNumber: string; vehicleNo: string; distanceKm: number }) {
    await sleep(5);
    if (faults.has('GSP_503')) return { ok: false as const, errorCode: 'GSP_503', retryable: true };
    // Validity: 1 day per 200 km (regular cargo), counted to midnight.
    const days = Math.max(1, Math.ceil(input.distanceKm / 200));
    const until = new Date();
    until.setUTCDate(until.getUTCDate() + days);
    until.setUTCHours(18, 29, 59, 0); // 23:59:59 IST
    return { ok: true as const, validUntil: until.toISOString(), txId: `GSP${sha256Hex(input.ewbNumber + input.vehicleNo).slice(0, 10).toUpperCase()}` };
  }

  async health() {
    return { provider: this.name, status: faults.has('ULIP_504') || faults.has('GSP_503') ? ('DEGRADED' as const) : ('UP' as const), detail: [...faults].join(',') || undefined };
  }
}

// ---------------------------------------------------------------- messaging (console sink)
class ConsoleMessaging implements Messaging {
  readonly name = 'console';
  readonly sent: Array<{ channel: string; to: string; text: string; at: string }> = [];
  async send(channel: 'SMS' | 'WHATSAPP' | 'EMAIL' | 'PUSH', to: string, text: string) {
    const masked = to.includes('@') ? to.replace(/^(.).*(@.*)$/, '$1•••$2') : `•••${to.slice(-4)}`;
    this.sent.push({ channel, to: masked, text, at: new Date().toISOString() });
    if (this.sent.length > 200) this.sent.shift();
    S.log?.info({ channel, to: masked }, `[messaging] ${text.slice(0, 160)}`);
    return { providerId: `msg_${Date.now()}` };
  }
  async health() {
    return { provider: this.name, status: 'UP' as const };
  }
}

// ---------------------------------------------------------------- local filesystem object storage
class LocalStorage implements Storage {
  readonly name = 'local-fs';
  private root: string;
  constructor(root: string) {
    this.root = resolve(root);
  }
  private path(key: string) {
    const p = resolve(join(this.root, key));
    if (!p.startsWith(this.root)) throw new Error('Invalid storage key');
    return p;
  }
  async put(key: string, data: Buffer) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, data);
  }
  async get(key: string) {
    try {
      return await readFile(this.path(key));
    } catch {
      return null;
    }
  }
  async delete(keys: string[]) {
    await Promise.all(keys.map((k) => rm(this.path(k), { force: true })));
  }
  async health() {
    return { provider: this.name, status: 'UP' as const };
  }
}

// In-memory storage for tests.
class MemoryStorage implements Storage {
  readonly name = 'memory';
  private m = new Map<string, Buffer>();
  async put(key: string, data: Buffer) {
    this.m.set(key, data);
  }
  async get(key: string) {
    return this.m.get(key) ?? null;
  }
  async delete(keys: string[]) {
    for (const k of keys) this.m.delete(k);
  }
  async health() {
    return { provider: this.name, status: 'UP' as const };
  }
}

export function createAdapters(opts: { storageDir: string; inMemoryStorage?: boolean }): Adapters {
  return {
    payments: new MockPaymentRail(),
    maps: new BuiltinMaps(),
    gsp: new MockGsp(),
    messaging: new ConsoleMessaging(),
    storage: opts.inMemoryStorage ? new MemoryStorage() : new LocalStorage(opts.storageDir),
    fastag: new MockFastagIssuer(),
    customs: new MockCustoms(),
    containers: new MockContainerTracking(),
    enforcement: new MockEnforcement(),
  };
}

// ---------------------------------------------------------------- FASTag issuer (NETC simulator)
const hashInt = (s: string) => parseInt(sha256Hex(s).slice(0, 8), 16);

class MockFastagIssuer implements FastagIssuer {
  readonly name = 'mock-netc-issuer';
  async tagStatus(tagId: string) {
    if (faults.has('FASTAG_DOWN')) return { status: 'UNAVAILABLE' as const };
    // About 1 in 25 demo tags is blacklisted (e.g. KYC lapse), as happens with real fleets.
    return hashInt(`tag:${tagId}`) % 25 === 0 ? { status: 'BLACKLISTED' as const, reason: 'KYC not updated' } : { status: 'ACTIVE' as const };
  }
  async recharge(tagId: string, amountMinor: number, reference: string) {
    if (faults.has('FASTAG_DOWN')) return { ok: false as const, error: 'ISSUER_UNAVAILABLE' };
    if (amountMinor < 100_00) return { ok: false as const, error: 'MIN_RECHARGE_100' };
    return { ok: true as const, issuerRef: `NETC${hashInt(`${tagId}:${reference}`).toString().padStart(10, '0')}` };
  }
  async raiseDispute(tagId: string, readerRef: string, reason: string) {
    if (faults.has('FASTAG_DOWN')) return { ok: false as const, error: 'ISSUER_UNAVAILABLE' };
    return { ok: true as const, disputeRef: `CB-${hashInt(`${tagId}:${readerRef}:${reason}`).toString(36).toUpperCase()}` };
  }
  async health() {
    return { provider: this.name, status: faults.has('FASTAG_DOWN') ? ('DOWN' as const) : ('UP' as const) };
  }
}

// ---------------------------------------------------------------- customs (ICEGATE simulator): status advances with time since filing
class MockCustoms implements CustomsGateway {
  readonly name = 'mock-icegate';
  async documentStatus(type: 'SHIPPING_BILL' | 'BILL_OF_ENTRY', number: string, filedAt: string) {
    if (faults.has('ICEGATE_DOWN')) return { status: 'UNAVAILABLE' as const };
    const h = (Date.now() - new Date(filedAt).getTime()) / 3_600_000;
    const at = (hrs: number) => new Date(new Date(filedAt).getTime() + hrs * 3_600_000).toISOString();
    if (hashInt(`q:${number}`) % 13 === 0 && h > 2) return { status: 'QUERY' as const, authorityRef: 'Query raised by assessing officer: classification of goods', at: at(2) };
    if (type === 'SHIPPING_BILL') {
      if (h >= 6) return { status: 'CLEARED' as const, authorityRef: `LEO ${number}`, at: at(6) };
      if (h >= 2) return { status: 'ASSESSED' as const, at: at(2) };
      return { status: 'FILED' as const };
    }
    if (h >= 30) return { status: 'CLEARED' as const, authorityRef: `OOC ${number}`, at: at(30) };
    if (h >= 12) return { status: 'DUTY_PAID' as const, authorityRef: `CHALLAN ${number.slice(-6)}`, at: at(12) };
    if (h >= 4) return { status: 'ASSESSED' as const, at: at(4) };
    return { status: 'FILED' as const };
  }
  async health() {
    return { provider: this.name, status: faults.has('ICEGATE_DOWN') ? ('DOWN' as const) : ('UP' as const) };
  }
}

// ---------------------------------------------------------------- container tracking (LDB simulator): reads follow the job plan
class MockContainerTracking implements ContainerTracking {
  readonly name = 'mock-ldb';
  async track(containerNo: string, plan: { direction: 'EXPORT' | 'IMPORT'; portCode: string; etd?: string | null; eta?: string | null; createdAt: string }) {
    if (faults.has('LDB_DOWN')) return null;
    const now = Date.now();
    const jitter = (hashInt(containerNo) % 180) * 60_000;
    const out: Array<{ event: string; at: string; location: string }> = [];
    const push = (event: string, t: number, location: string) => {
      if (t <= now) out.push({ event, at: new Date(t).toISOString(), location });
    };
    if (plan.direction === 'EXPORT') {
      const etd = plan.etd ? new Date(plan.etd).getTime() : new Date(plan.createdAt).getTime() + 5 * 86_400_000;
      push('GATE_IN_PORT', etd - 2 * 86_400_000 + jitter, `${plan.portCode} terminal gate`);
      push('LOADED_ON_VESSEL', etd - 6 * 3_600_000 + jitter, `${plan.portCode} berth`);
      push('SAILED', etd + jitter, plan.portCode);
    } else {
      const eta = plan.eta ? new Date(plan.eta).getTime() : new Date(plan.createdAt).getTime() + 2 * 86_400_000;
      push('VESSEL_ARRIVED', eta, plan.portCode);
      push('DISCHARGED', eta + 8 * 3_600_000 + jitter, `${plan.portCode} yard`);
    }
    return out;
  }
  async health() {
    return { provider: this.name, status: faults.has('LDB_DOWN') ? ('DOWN' as const) : ('UP' as const) };
  }
}

// ---------------------------------------------------------------- e-challan (Parivahan simulator): deterministic per registration
const OFFENCES = [
  { offence: 'Overloading beyond permissible GVW', section: 'MV Act s.194(1)', amountMinor: 22_000_00 },
  { offence: 'Driving without valid PUC', section: 'MV Act s.190(2)', amountMinor: 10_000_00 },
  { offence: 'Over-speeding (medium goods vehicle)', section: 'MV Act s.183', amountMinor: 4_000_00 },
  { offence: 'No-entry time violation', section: 'MV Act s.177A', amountMinor: 2_000_00 },
  { offence: 'Driver without seat belt', section: 'MV Act s.194B', amountMinor: 1_000_00 },
  { offence: 'Wrong-side driving / dangerous driving', section: 'MV Act s.184', amountMinor: 5_000_00 },
];
const PLACES_FOR_CHALLAN = [['NH44 Krishnagiri', 'TN'], ['Outer Ring Road, Bengaluru', 'KA'], ['Pune–Bengaluru highway, Satara', 'MH'], ['Western Express Highway, Mumbai', 'MH'], ['GT Karnal Road, Delhi', 'DL'], ['Salem bypass', 'TN']] as const;

class MockEnforcement implements Enforcement {
  readonly name = 'mock-parivahan-echallan';
  async challans(regNo: string) {
    if (faults.has('PARIVAHAN_DOWN')) return null;
    const norm = regNo.toUpperCase().replace(/[\s-]/g, '');
    const n = hashInt(`ch:${norm}`) % 4; // 0–3 challans per vehicle
    const out = [];
    for (let i = 0; i < n; i++) {
      const h = hashInt(`${norm}:${i}`);
      const o = OFFENCES[h % OFFENCES.length]!;
      const p = PLACES_FOR_CHALLAN[Math.floor(h / 16) % PLACES_FOR_CHALLAN.length]!;
      const daysAgo = 2 + (h % 75);
      out.push({ challanNo: `${p[1]}${(h % 1e10).toString().padStart(10, '0')}${i}`, offence: o.offence, section: o.section, amountMinor: o.amountMinor, issuedAt: new Date(Date.now() - daysAgo * 86_400_000 - (h % 600) * 60_000).toISOString(), place: p[0], state: p[1], status: (h % 5 === 0 ? 'PAID' : h % 7 === 0 ? 'VIRTUAL_COURT' : 'PENDING') as 'PENDING' | 'PAID' | 'VIRTUAL_COURT' });
    }
    return out;
  }
  async health() {
    return { provider: this.name, status: faults.has('PARIVAHAN_DOWN') ? ('DOWN' as const) : ('UP' as const) };
  }
}
