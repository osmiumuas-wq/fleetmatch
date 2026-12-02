// EXIM port & container paperwork: jobs with their customs broker (CHA), ISO 6346-validated containers, SOLAS VGM,
// milestone timeline (manual, LDB RFID reads, ICEGATE status), document pipeline (shipping bill → LEO, bill of
// entry → duty → OOC, delivery order, EIR…), live detention & demurrage clocks and cut-off alerts.

import { CONTAINER_TYPES, DEFAULT_TARIFF, EXIM_MILESTONES, containerType, dndCharge, eximPort, normalizeContainerNumber, ref, requiredDocuments, validContainerNumber, type DndTariff } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { badRequest, conflict, notFound, unprocessable } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { notifyOrg } from '../platform/notify.ts';
import { S } from '../platform/services.ts';

type Row = Record<string, any>;

const EXTRA_EVENTS = ['RAIL_LOADED', 'RAIL_ARRIVED_ICD', 'CUSTOMS_EXAMINATION', 'EMPTY_PICKUP', 'STUFFED', 'DELIVERED', 'DESTUFFED', 'EMPTY_RETURNED'];
export const allowedEvents = (direction: 'EXPORT' | 'IMPORT') => [...new Set([...EXIM_MILESTONES[direction], ...EXTRA_EVENTS])];

export function defaultCutoffs(etd: string | null | undefined) {
  if (!etd) return {};
  const t = new Date(etd).getTime();
  const iso = (h: number) => new Date(t - h * 3_600_000).toISOString();
  // Typical Indian gateway practice; the line's booking confirmation overrides these.
  return { siCutoff: iso(72), vgmCutoff: iso(36), docsCutoff: iso(30), gateCutoff: iso(24) };
}

export function eximRequiredDocs(job: { direction: 'EXPORT' | 'IMPORT'; cargo_type: string; cargo_value_minor: number; fta_claim: boolean; agri: boolean }) {
  return requiredDocuments({ cargoType: job.cargo_type, cargoValueMinor: Number(job.cargo_value_minor), tempControlled: false, interstate: true, supplyType: 'SALE', insured: false, entersDelhi: false, exim: { direction: job.direction, ftaClaim: job.fta_claim, agri: job.agri } }).filter((d) => EXIM_CODES.has(d.code) || d.code === 'PACKING_LIST' || d.code === 'WEIGHMENT_SLIP');
}
const EXIM_CODES = new Set(['IEC', 'COMMERCIAL_INVOICE', 'SHIPPING_BILL', 'BILL_OF_ENTRY', 'DUTY_CHALLAN', 'BILL_OF_LADING', 'DELIVERY_ORDER', 'VGM', 'GATE_IN_FORM13', 'EIR', 'CERT_OF_ORIGIN', 'SHIPPING_INSTRUCTION', 'PHYTOSANITARY']);

export async function createJob(sql: Sql, actor: Actor, b: { direction: 'EXPORT' | 'IMPORT'; mode?: 'FCL' | 'LCL'; portCode: string; inlandPlaceCode?: string; shippingLine?: string; vessel?: string; voyage?: string; bookingNo?: string; blNo?: string; etd?: string; eta?: string; incoterm?: string; commodity?: string; hsCode?: string; cargoType?: string; cargoValueMinor?: number; ftaClaim?: boolean; agri?: boolean; chaOrgId?: string | null; notes?: string }) {
  if (!eximPort(b.portCode)) throw badRequest('UNKNOWN_PORT', 'Choose a supported gateway port');
  if (b.chaOrgId) {
    const cha = await sql.maybe<{ type: string }>(`SELECT type FROM core.orgs WHERE id = $1 AND status = 'ACTIVE'`, [b.chaOrgId]);
    if (!cha || cha.type !== 'PARTNER') throw badRequest('INVALID_CHA', 'The customs broker must be an active partner organisation');
  }
  const job = await sql.one<Row>(
    `INSERT INTO exim.jobs (ref, org_id, cha_org_id, direction, mode, port_code, inland_place_code, shipping_line, vessel, voyage, booking_no, bl_no, etd, eta, cutoffs, incoterm, commodity, hs_code, cargo_type, cargo_value_minor, fta_claim, agri, tariff, notes, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25) RETURNING *`,
    [ref(b.direction === 'EXPORT' ? 'EXP' : 'IMP'), actor.orgId, b.chaOrgId ?? null, b.direction, b.mode ?? 'FCL', b.portCode, b.inlandPlaceCode ?? null, b.shippingLine ?? null, b.vessel ?? null, b.voyage ?? null, b.bookingNo ?? null, b.blNo ?? null, b.etd ?? null, b.eta ?? null, JSON.stringify(b.direction === 'EXPORT' ? defaultCutoffs(b.etd) : {}), b.incoterm ?? null, b.commodity ?? null, b.hsCode ?? null, b.cargoType ?? 'GENERAL', b.cargoValueMinor ?? 0, b.ftaClaim ?? false, b.agri ?? false, JSON.stringify(DEFAULT_TARIFF), b.notes ?? null, actor.userId],
  );
  for (const d of eximRequiredDocs(job as never)) {
    await sql.query(`INSERT INTO exim.documents (job_id, org_id, cha_org_id, doc_type, status, created_by) VALUES ($1, $2, $3, $4, 'PENDING', $5)`, [job.id, job.org_id, job.cha_org_id, d.code, actor.userId]);
  }
  await audit(sql, actor, { action: 'exim.job_created', entityType: 'exim_job', entityId: job.id, data: { direction: b.direction, port: b.portCode } });
  return job;
}

// Cross-organisation notice: call from a system transaction (tenant RLS cannot write another org's inbox).
export async function notifyChaAssigned(sql: Sql, job: Row, fromOrgName: string) {
  if (!job.cha_org_id) return;
  await notifyOrg(sql, job.cha_org_id, { template: 'exim.assigned', title: `New ${String(job.direction).toLowerCase()} job ${job.ref}`, body: `${fromOrgName} assigned you as customs broker at ${eximPort(job.port_code)?.name ?? job.port_code}`, severity: 'INFO', link: `/exim/${job.id}` });
}

export async function loadJob(sql: Sql, jobId: string): Promise<Row> {
  const j = await sql.maybe<Row>(`SELECT * FROM exim.jobs WHERE id = $1`, [jobId]);
  if (!j) throw notFound('EXIM job');
  return j;
}

export async function addContainer(sql: Sql, actor: Actor, jobId: string, b: { containerNo: string; isoType: string; sealLine?: string; sealCustoms?: string; rfidEseal?: string; tareKg?: number }) {
  const job = await loadJob(sql, jobId);
  const no = normalizeContainerNumber(b.containerNo);
  if (!validContainerNumber(no)) throw unprocessable('INVALID_CONTAINER_NUMBER', `${no} fails the ISO 6346 check digit — check the number on the container door`);
  const t = containerType(b.isoType);
  if (!t) throw badRequest('INVALID_ISO_TYPE', `Container type must be one of ${CONTAINER_TYPES.map((c) => c.code).join(', ')}`);
  const exists = await sql.maybe(`SELECT 1 FROM exim.containers WHERE job_id = $1 AND container_no = $2`, [jobId, no]);
  if (exists) throw conflict('CONTAINER_EXISTS', 'This container is already on the job');
  const c = await sql.one<Row>(
    `INSERT INTO exim.containers (job_id, org_id, cha_org_id, container_no, iso_type, size, seal_line, seal_customs, rfid_eseal, tare_kg) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
    [jobId, job.org_id, job.cha_org_id, no, t.code, t.size, b.sealLine ?? null, b.sealCustoms ?? null, b.rfidEseal ?? null, b.tareKg ?? t.tareKg],
  );
  await sql.query(`UPDATE exim.jobs SET status = CASE WHEN status = 'OPEN' THEN 'IN_PROGRESS' ELSE status END, updated_at = now() WHERE id = $1`, [jobId]);
  await audit(sql, actor, { action: 'exim.container_added', entityType: 'exim_container', entityId: c.id, data: { containerNo: no, isoType: t.code } });
  return c;
}

// SOLAS VGM. Method 1: weigh the packed container. Method 2: cargo + packing + container tare (certified).
export async function recordVgm(sql: Sql, actor: Actor, containerId: string, b: { method: 1 | 2; grossKg?: number; cargoKg?: number; tareKg?: number; slipNo?: string; signatory: string }) {
  const c = await sql.maybe<Row>(`SELECT * FROM exim.containers WHERE id = $1 FOR UPDATE`, [containerId]);
  if (!c) throw notFound('Container');
  const t = containerType(c.iso_type)!;
  const tare = b.tareKg ?? c.tare_kg ?? t.tareKg;
  let vgm: number;
  if (b.method === 1) {
    if (!b.grossKg || !b.slipNo) throw badRequest('VGM_METHOD1', 'Method 1 needs the weighbridge gross weight of the packed container and the slip number');
    vgm = b.grossKg;
  } else {
    if (!b.cargoKg) throw badRequest('VGM_METHOD2', 'Method 2 needs the total weight of cargo, packing and securing material');
    vgm = b.cargoKg + tare;
  }
  if (vgm <= tare) throw unprocessable('VGM_IMPLAUSIBLE', 'VGM cannot be less than the container tare');
  if (vgm > t.maxGrossKg) throw unprocessable('VGM_OVER_MAX_GROSS', `VGM ${vgm} kg exceeds the container's maximum gross ${t.maxGrossKg} kg — the terminal will refuse it`);
  await sql.query(`UPDATE exim.containers SET vgm_kg = $2, vgm_method = $3, vgm_slip_no = $4, vgm_signatory = $5, vgm_at = now(), tare_kg = $6, cargo_kg = $7 WHERE id = $1`, [containerId, vgm, b.method, b.slipNo ?? null, b.signatory, tare, vgm - tare]);
  await sql.query(`UPDATE exim.documents SET status = 'SUBMITTED', number = coalesce(number, $3), updated_at = now(), data = data || $4::jsonb WHERE job_id = $1 AND doc_type = 'VGM' AND (container_id = $2 OR container_id IS NULL)`, [c.job_id, containerId, `VGM-${c.container_no}`, JSON.stringify({ [c.container_no]: { vgmKg: vgm, method: b.method } })]);
  await audit(sql, actor, { action: 'exim.vgm_declared', entityType: 'exim_container', entityId: containerId, data: { vgmKg: vgm, method: b.method } });
  return { vgmKg: vgm, method: b.method };
}

const EVENT_EFFECTS: Record<string, { docType: string; status: string }> = {
  LEO: { docType: 'SHIPPING_BILL', status: 'CLEARED' },
  BE_FILED: { docType: 'BILL_OF_ENTRY', status: 'FILED' },
  OOC: { docType: 'BILL_OF_ENTRY', status: 'CLEARED' },
  DO_ISSUED: { docType: 'DELIVERY_ORDER', status: 'ISSUED' },
  GATE_IN_PORT: { docType: 'GATE_IN_FORM13', status: 'ISSUED' },
};

export async function addEvent(sql: Sql, actor: Actor | null, jobId: string, b: { containerId?: string | null; event: string; at?: string; location?: string; ref?: string; note?: string; source?: 'MANUAL' | 'LDB' | 'ICEGATE' | 'LINE' | 'DRIVER' | 'SYSTEM'; fileId?: string }) {
  const job = await loadJob(sql, jobId);
  if (!allowedEvents(job.direction).includes(b.event) && !b.event.startsWith('ALERT_')) throw badRequest('INVALID_EVENT', `Unknown ${job.direction.toLowerCase()} milestone`);
  if (b.containerId) {
    const c = await sql.maybe(`SELECT 1 FROM exim.containers WHERE id = $1 AND job_id = $2`, [b.containerId, jobId]);
    if (!c) throw notFound('Container');
  }
  const at = b.at ?? new Date().toISOString();
  if (new Date(at).getTime() > Date.now() + 10 * 60_000) throw badRequest('FUTURE_EVENT', 'A milestone cannot be in the future');
  const ins = await sql.maybe<{ id: string }>(
    `INSERT INTO exim.events (job_id, container_id, org_id, cha_org_id, event, at, location, source, ref, note, file_id, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT DO NOTHING RETURNING id`,
    [jobId, b.containerId ?? null, job.org_id, job.cha_org_id, b.event, at, b.location ?? null, b.source ?? 'MANUAL', b.ref ?? null, b.note ?? null, b.fileId ?? null, actor?.userId ?? null],
  );
  if (!ins) return { duplicate: true };
  if (b.event.startsWith('ALERT_')) return { id: ins.id };
  const targets = b.containerId ? [b.containerId] : (await sql.query<{ id: string }>(`SELECT id FROM exim.containers WHERE job_id = $1`, [jobId])).map((c) => c.id);
  for (const cid of targets) await sql.query(`UPDATE exim.containers SET status = $2, last_event = $2, last_event_at = $3, last_location = coalesce($4, last_location) WHERE id = $1 AND (last_event_at IS NULL OR last_event_at <= $3)`, [cid, b.event, at, b.location ?? null]);
  const eff = EVENT_EFFECTS[b.event];
  if (eff) await sql.query(`UPDATE exim.documents SET status = $3, authority_ref = coalesce(authority_ref, $4), authority_at = coalesce(authority_at, $5), updated_at = now() WHERE job_id = $1 AND doc_type = $2`, [jobId, eff.docType, eff.status, b.ref ?? null, at]);
  // Job completes when every container reaches the final milestone of its direction.
  const final = job.direction === 'EXPORT' ? 'SAILED' : 'EMPTY_RETURNED';
  const open = await sql.one<{ n: number; total: number }>(`SELECT count(*) FILTER (WHERE coalesce(last_event, '') <> $2)::int AS n, count(*)::int AS total FROM exim.containers WHERE job_id = $1`, [jobId, final]);
  await sql.query(`UPDATE exim.jobs SET status = CASE WHEN $2 AND status <> 'CANCELLED' THEN 'COMPLETED' WHEN status = 'OPEN' THEN 'IN_PROGRESS' ELSE status END, updated_at = now() WHERE id = $1`, [jobId, open.total > 0 && open.n === 0]);
  if (actor) await audit(sql, actor, { action: 'exim.milestone', entityType: 'exim_job', entityId: jobId, data: { event: b.event, containerId: b.containerId ?? null } });
  return { id: ins.id };
}

export async function upsertDocument(sql: Sql, actor: Actor, jobId: string, b: { docType: string; containerId?: string | null; number?: string; docDate?: string; status?: string; fileId?: string; authorityRef?: string; data?: Record<string, unknown> }) {
  const job = await loadJob(sql, jobId);
  const existing = await sql.maybe<{ id: string }>(`SELECT id FROM exim.documents WHERE job_id = $1 AND doc_type = $2 AND coalesce(container_id::text, '') = coalesce($3::text, '') ORDER BY created_at LIMIT 1`, [jobId, b.docType, b.containerId ?? null]);
  const status = b.status ?? (b.number || b.fileId ? 'SUBMITTED' : 'PENDING');
  let id: string;
  if (existing) {
    await sql.query(
      `UPDATE exim.documents SET number = coalesce($2, number), doc_date = coalesce($3::date, doc_date), status = $4, file_id = coalesce($5, file_id), authority_ref = coalesce($6, authority_ref), data = data || $7::jsonb, updated_at = now() WHERE id = $1`,
      [existing.id, b.number ?? null, b.docDate ?? null, status, b.fileId ?? null, b.authorityRef ?? null, JSON.stringify(b.data ?? {})],
    );
    id = existing.id;
  } else {
    id = (await sql.one<{ id: string }>(`INSERT INTO exim.documents (job_id, container_id, org_id, cha_org_id, doc_type, number, doc_date, status, file_id, authority_ref, data, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`, [jobId, b.containerId ?? null, job.org_id, job.cha_org_id, b.docType, b.number ?? null, b.docDate ?? null, status, b.fileId ?? null, b.authorityRef ?? null, JSON.stringify(b.data ?? {}), actor.userId])).id;
  }
  if (b.docType === 'BILL_OF_ENTRY' && status === 'FILED') await addEvent(sql, actor, jobId, { event: 'BE_FILED', ref: b.number, source: 'MANUAL' }).catch(() => undefined);
  await audit(sql, actor, { action: 'exim.document', entityType: 'exim_document', entityId: id, data: { docType: b.docType, status } });
  return { id, status };
}

// Pull container reads (LDB) and customs status (ICEGATE) for one job.
export async function syncJob(sql: Sql, jobId: string) {
  const job = await loadJob(sql, jobId);
  const containers = await sql.query<Row>(`SELECT * FROM exim.containers WHERE job_id = $1`, [jobId]);
  let events = 0;
  let ldb = true;
  for (const c of containers) {
    const reads = await S.adapters.containers.track(c.container_no, { direction: job.direction, portCode: job.port_code, etd: job.etd, eta: job.eta, createdAt: new Date(job.created_at).toISOString() });
    if (!reads) { ldb = false; continue; }
    for (const r of reads) {
      const res = await addEvent(sql, null, jobId, { containerId: c.id, event: r.event, at: r.at, location: r.location, source: 'LDB' });
      if (!('duplicate' in res)) events++;
    }
  }
  let customs = true;
  const docs = await sql.query<Row>(`SELECT * FROM exim.documents WHERE job_id = $1 AND doc_type IN ('SHIPPING_BILL','BILL_OF_ENTRY') AND number IS NOT NULL AND status NOT IN ('CLEARED','REJECTED')`, [jobId]);
  for (const d of docs) {
    const filedAt = new Date(d.data?.filedAt ?? d.updated_at).toISOString();
    const s = await S.adapters.customs.documentStatus(d.doc_type, d.number, filedAt);
    if (s.status === 'UNAVAILABLE') { customs = false; continue; }
    if (s.status !== d.status) {
      await sql.query(`UPDATE exim.documents SET status = $2, authority_ref = coalesce($3, authority_ref), authority_at = coalesce($4::timestamptz, authority_at), updated_at = now() WHERE id = $1`, [d.id, s.status, s.authorityRef ?? null, s.at ?? null]);
      if (s.status === 'CLEARED') {
        await addEvent(sql, null, jobId, { event: d.doc_type === 'SHIPPING_BILL' ? 'LEO' : 'OOC', at: s.at, ref: s.authorityRef, source: 'ICEGATE' });
        events++;
      }
      if (s.status === 'QUERY') await notifyOrg(sql, job.cha_org_id ?? job.org_id, { template: 'exim.query', title: `Customs query on ${job.ref}`, body: s.authorityRef ?? 'The assessing officer raised a query', severity: 'WARNING', link: `/exim/${jobId}` });
    }
  }
  return { events, ldb, customs, syncedAt: new Date().toISOString() };
}

export function containerClocks(job: Row, c: Row, events: Row[]) {
  const tariff = { ...DEFAULT_TARIFF, ...(job.tariff ?? {}) } as { demurrage: DndTariff; detention: DndTariff };
  const at = (e: string) => events.filter((x) => (x.container_id === c.id || x.container_id === null) && x.event === e).map((x) => x.at).sort()[0] ?? null;
  if (job.direction === 'EXPORT') {
    return { detention: dndCharge(tariff.detention, c.size, at('EMPTY_PICKUP'), at('GATE_IN_PORT')), demurrage: dndCharge(tariff.demurrage, c.size, at('GATE_IN_PORT'), at('LOADED_ON_VESSEL')) };
  }
  return { demurrage: dndCharge(tariff.demurrage, c.size, at('DISCHARGED'), at('GATE_OUT_PORT')), detention: dndCharge(tariff.detention, c.size, at('GATE_OUT_PORT'), at('EMPTY_RETURNED')) };
}

export type JobDetail = Row & { containers: Array<Row & { clocks: ReturnType<typeof containerClocks> }>; events: Row[]; documents: Row[]; owner: Row | null; cha: Row | null; cutoffs: Array<{ key: string; at: string; doc: string; done: boolean; overdue: boolean }>; allowedEvents: string[] };

export async function jobDetail(sql: Sql, jobId: string): Promise<JobDetail> {
  const job = await loadJob(sql, jobId);
  const [containers, events, documents] = await Promise.all([
    sql.query<Row>(`SELECT * FROM exim.containers WHERE job_id = $1 ORDER BY created_at`, [jobId]),
    sql.query<Row>(`SELECT * FROM exim.events WHERE job_id = $1 AND event NOT LIKE 'ALERT_%' ORDER BY at`, [jobId]),
    sql.query<Row>(`SELECT * FROM exim.documents WHERE job_id = $1 ORDER BY doc_type`, [jobId]),
  ]);
  const parties = await sql.query<Row>(`SELECT id, name, type FROM core.orgs WHERE id = ANY($1)`, [[job.org_id, job.cha_org_id].filter(Boolean)]);
  const withClocks: Array<Row & { clocks: ReturnType<typeof containerClocks> }> = containers.map((c) => ({ ...c, clocks: containerClocks(job, c, events) }));
  const now = Date.now();
  const cutoffs = Object.entries(job.cutoffs ?? {}).map(([k, v]) => {
    const need = k === 'vgmCutoff' ? 'VGM' : k === 'siCutoff' ? 'SHIPPING_INSTRUCTION' : k === 'docsCutoff' ? 'SHIPPING_BILL' : 'GATE_IN_FORM13';
    const doc = documents.find((d) => d.doc_type === need);
    const done = !!doc && ['SUBMITTED', 'FILED', 'ASSESSED', 'DUTY_PAID', 'CLEARED', 'ISSUED'].includes(doc.status);
    return { key: k, at: v as string, doc: need, done, overdue: !done && new Date(v as string).getTime() < now };
  });
  return { ...job, port: eximPort(job.port_code), owner: parties.find((p) => p.id === job.org_id) ?? null, cha: parties.find((p) => p.id === job.cha_org_id) ?? null, containers: withClocks, events, documents, cutoffs, allowedEvents: allowedEvents(job.direction) };
}

// Scheduled: free-time and cut-off alerts, plus LDB/ICEGATE sync for live jobs.
export async function eximWatch(): Promise<number> {
  return S.db.system(async (sql) => {
    const jobs = await sql.query<Row>(`SELECT * FROM exim.jobs WHERE status IN ('OPEN','IN_PROGRESS')`);
    let alerts = 0;
    for (const job of jobs) {
      await syncJob(sql, job.id).catch(() => undefined);
      const d = await jobDetail(sql, job.id);
      for (const c of d.containers) {
        for (const kind of ['demurrage', 'detention'] as const) {
          const clk = c.clocks[kind];
          if (!clk.running || !clk.freeUntil) continue;
          const left = new Date(clk.freeUntil).getTime() - Date.now();
          if (left < 24 * 3_600_000) {
            const r = await addEvent(sql, null, job.id, { containerId: c.id, event: `ALERT_${kind.toUpperCase()}_FREE_TIME`, source: 'SYSTEM' });
            if (!('duplicate' in r)) {
              alerts++;
              const msg = left > 0 ? `free time ends ${new Date(clk.freeUntil).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}` : `free time is over — ₹${Math.round(clk.amountMinor / 100).toLocaleString('en-IN')} accrued so far`;
              for (const org of [job.org_id, job.cha_org_id].filter(Boolean)) await notifyOrg(sql, org, { template: 'exim.dnd', title: `${c.container_no}: ${kind} ${left > 0 ? 'starts soon' : 'running'}`, body: `${job.ref} — ${msg}`, severity: 'WARNING', link: `/exim/${job.id}` });
            }
          }
        }
      }
      for (const co of d.cutoffs) {
        if (co.done) continue;
        const left = new Date(co.at).getTime() - Date.now();
        if (left < 12 * 3_600_000) {
          const r = await addEvent(sql, null, job.id, { event: `ALERT_${co.key.toUpperCase()}`, source: 'SYSTEM' });
          if (!('duplicate' in r)) {
            alerts++;
            for (const org of [job.org_id, job.cha_org_id].filter(Boolean)) await notifyOrg(sql, org, { template: 'exim.cutoff', title: `${job.ref}: ${co.doc.replace(/_/g, ' ').toLowerCase()} ${left > 0 ? 'cut-off in under 12 h' : 'cut-off missed'}`, body: `Vessel ${job.vessel ?? ''} ${job.voyage ?? ''}`.trim(), severity: left > 0 ? 'WARNING' : 'CRITICAL', link: `/exim/${job.id}` });
          }
        }
      }
    }
    return alerts;
  });
}
