// FASTag & toll management: per-vehicle tag accounts, toll debits per trip, anomaly detection (wrong class,
// double charge, phantom debit while the truck is elsewhere, missed return discount), chargeback disputes,
// low-balance alerts with auto top-up, and plaza crossings used as location evidence when GPS goes quiet.

import { ACTIVE_TRIP_STATES, TOLL_FLAG_LABEL, estimateTolls, plazaByCode, plazaRateMinor, ref, tollCategoryFor, tollFlags, vehicleClass, type TollCategory, type TollFlag } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { badRequest, conflict, notFound, unprocessable } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { notifyOrg } from '../platform/notify.ts';
import { S } from '../platform/services.ts';
import { ingestTelemetry, type TripRow } from './exec.ts';

interface Account { id: string; org_id: string; vehicle_id: string; tag_id: string; tag_category: string; status: string; balance_minor: number; low_balance_minor: number; auto_recharge_minor: number | null }

export async function vehicleTollCategory(sql: Sql, vehicleId: string): Promise<{ category: TollCategory; regNo: string; orgId: string }> {
  const v = await sql.maybe<{ vehicle_class: string; gvw_kg: number; registration_no: string; org_id: string }>(`SELECT vehicle_class, gvw_kg, registration_no, org_id FROM fleet.vehicles WHERE id = $1`, [vehicleId]);
  if (!v) throw notFound('Vehicle');
  const cls = vehicleClass(v.vehicle_class);
  return { category: tollCategoryFor(cls.axles, Number(v.gvw_kg) || cls.gvwKg), regNo: v.registration_no, orgId: v.org_id };
}

export async function linkFastag(sql: Sql, actor: Actor, vehicleId: string, b: { issuer: string; tagId: string; balanceMinor?: number; lowBalanceMinor?: number; autoRechargeMinor?: number | null }) {
  const vc = await vehicleTollCategory(sql, vehicleId);
  if (vc.orgId !== actor.orgId && !actor.isPlatform) throw notFound('Vehicle');
  const tag = b.tagId.toUpperCase().replace(/\s/g, '');
  if (!/^[0-9A-F]{16,24}$/.test(tag)) throw badRequest('INVALID_TAG_ID', 'FASTag ID is the 16–24 character hexadecimal tag number printed on the sticker');
  const status = await S.adapters.fastag.tagStatus(tag);
  const st = status.status === 'UNAVAILABLE' ? 'ACTIVE' : status.status;
  const row = await sql.one<{ id: string }>(
    `INSERT INTO toll.fastag_accounts (org_id, vehicle_id, issuer, tag_id, tag_category, status, balance_minor, low_balance_minor, auto_recharge_minor, last_synced_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, now())
     ON CONFLICT (vehicle_id) DO UPDATE SET issuer = EXCLUDED.issuer, tag_id = EXCLUDED.tag_id, status = EXCLUDED.status, low_balance_minor = EXCLUDED.low_balance_minor, auto_recharge_minor = EXCLUDED.auto_recharge_minor, last_synced_at = now()
     RETURNING id`,
    [vc.orgId, vehicleId, b.issuer, tag, vc.category, st, b.balanceMinor ?? 0, b.lowBalanceMinor ?? 2000_00, b.autoRechargeMinor ?? null],
  );
  await sql.query(`UPDATE fleet.vehicles SET fastag_id = $2 WHERE id = $1`, [vehicleId, `${tag.slice(0, 4)}…${tag.slice(-4)}`]);
  await audit(sql, actor, { action: 'fastag.linked', entityType: 'fastag', entityId: row.id, data: { issuer: b.issuer, category: vc.category } });
  return { id: row.id, status: st, category: vc.category };
}

export async function rechargeFastag(sql: Sql, actor: Actor | null, accountId: string, amountMinor: number, auto = false) {
  const a = await sql.maybe<Account>(`SELECT * FROM toll.fastag_accounts WHERE id = $1 FOR UPDATE`, [accountId]);
  if (!a || (actor && a.org_id !== actor.orgId && !actor.isPlatform)) throw notFound('FASTag account');
  if (a.status === 'BLACKLISTED' || a.status === 'HOTLISTED' || a.status === 'CLOSED') throw conflict('TAG_NOT_RECHARGEABLE', `This tag is ${a.status.toLowerCase()} — contact the issuer bank`);
  const reference = ref('FTR', 8);
  const r = await S.adapters.fastag.recharge(a.tag_id, amountMinor, reference);
  if (!r.ok) {
    await sql.query(`INSERT INTO toll.recharges (org_id, account_id, amount_minor, ref, status, auto, created_by) VALUES ($1, $2, $3, $4, 'FAILED', $5, $6)`, [a.org_id, a.id, amountMinor, reference, auto, actor?.userId ?? null]);
    throw unprocessable('RECHARGE_FAILED', r.error === 'MIN_RECHARGE_100' ? 'Minimum recharge is ₹100' : 'The issuer bank did not accept the recharge — try again shortly');
  }
  const bal = Number(a.balance_minor) + amountMinor;
  await sql.query(`UPDATE toll.fastag_accounts SET balance_minor = $2, status = CASE WHEN status = 'LOW_BALANCE' AND $2 >= low_balance_minor THEN 'ACTIVE' ELSE status END, last_synced_at = now() WHERE id = $1`, [a.id, bal]);
  await sql.query(`INSERT INTO toll.recharges (org_id, account_id, amount_minor, ref, status, auto, created_by) VALUES ($1, $2, $3, $4, 'SUCCESS', $5, $6)`, [a.org_id, a.id, amountMinor, r.issuerRef, auto, actor?.userId ?? null]);
  if (actor) await audit(sql, actor, { action: 'fastag.recharged', entityType: 'fastag', entityId: a.id, data: { amountMinor } });
  return { balanceMinor: bal, issuerRef: r.issuerRef };
}

// Records one toll debit (an issuer notification). Idempotent on the reader reference.
export async function recordTollDebit(sql: Sql, b: { vehicleId: string; plazaCode: string; txnAt: string; readerRef: string; tripId?: string | null; chargedCategory?: TollCategory; amountMinor?: number }) {
  const dup = await sql.maybe<{ id: string }>(`SELECT id FROM toll.transactions WHERE reader_ref = $1`, [b.readerRef]);
  if (dup) return { id: dup.id, duplicate: true, flags: [] as TollFlag[] };
  const plaza = plazaByCode(b.plazaCode);
  if (!plaza) throw badRequest('UNKNOWN_PLAZA', 'Unknown toll plaza');
  const vc = await vehicleTollCategory(sql, b.vehicleId);
  const charged = b.chargedCategory ?? vc.category;
  const amount = b.amountMinor ?? plazaRateMinor(plaza, charged);
  const acct = await sql.maybe<Account>(`SELECT * FROM toll.fastag_accounts WHERE vehicle_id = $1 FOR UPDATE`, [b.vehicleId]);
  const trip = b.tripId ? await sql.maybe<{ id: string }>(`SELECT id FROM exec.trips WHERE id = $1`, [b.tripId]) : await sql.maybe<{ id: string }>(`SELECT id FROM exec.trips WHERE vehicle_id = $1 AND state = ANY($2) LIMIT 1`, [b.vehicleId, ACTIVE_TRIP_STATES]);
  const pos = await sql.maybe<{ lat: number; lon: number }>(`SELECT lat, lon FROM exec.telemetry WHERE vehicle_id = $1 AND source <> 'FASTAG' AND recorded_at BETWEEN $2::timestamptz - interval '20 minutes' AND $2::timestamptz + interval '20 minutes' ORDER BY abs(extract(epoch FROM recorded_at - $2::timestamptz)) LIMIT 1`, [b.vehicleId, b.txnAt]);
  const history = await sql.query<{ id: string; plaza_code: string; amount_minor: number; charged_category: TollCategory; txn_at: Date }>(`SELECT id, plaza_code, amount_minor, charged_category, txn_at FROM toll.transactions WHERE vehicle_id = $1 AND txn_at > $2::timestamptz - interval '26 hours' AND txn_at < $2::timestamptz + interval '1 hour'`, [b.vehicleId, b.txnAt]);
  const flags = tollFlags(
    { id: 'new', plazaCode: plaza.code, amountMinor: amount, chargedCategory: charged, txnAt: b.txnAt, vehiclePosAt: pos, onTrip: !!trip },
    vc.category,
    history.map((h) => ({ id: h.id, plazaCode: h.plaza_code, amountMinor: Number(h.amount_minor), chargedCategory: h.charged_category, txnAt: new Date(h.txn_at).toISOString(), onTrip: true })),
  );
  const row = await sql.one<{ id: string }>(
    `INSERT INTO toll.transactions (org_id, vehicle_id, account_id, trip_id, plaza_code, plaza_name, highway, amount_minor, charged_category, vehicle_category, txn_at, reader_ref, flags) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id`,
    [vc.orgId, b.vehicleId, acct?.id ?? null, trip?.id ?? null, plaza.code, plaza.name, plaza.highway, amount, charged, vc.category, b.txnAt, b.readerRef, flags],
  );
  if (acct) {
    const bal = Number(acct.balance_minor) - amount;
    const low = bal < Number(acct.low_balance_minor);
    await sql.query(`UPDATE toll.fastag_accounts SET balance_minor = $2, status = CASE WHEN status IN ('ACTIVE','LOW_BALANCE') THEN (CASE WHEN $3 THEN 'LOW_BALANCE' ELSE 'ACTIVE' END) ELSE status END WHERE id = $1`, [acct.id, bal, low]);
    if (low && acct.status === 'ACTIVE') {
      if (acct.auto_recharge_minor) await rechargeFastag(sql, null, acct.id, Number(acct.auto_recharge_minor), true).catch(() => undefined);
      else await notifyOrg(sql, vc.orgId, { template: 'fastag.low', title: `FASTag low: ${vc.regNo}`, body: `Balance ₹${Math.round(bal / 100).toLocaleString('en-IN')} after ${plaza.name}. Recharge to avoid double cash toll.`, severity: 'WARNING', link: '/tolls' }, ['OWNER', 'ADMIN', 'DISPATCHER', 'FINANCE']);
    }
  }
  if (flags.length) {
    await notifyOrg(sql, vc.orgId, { template: 'toll.anomaly', title: `Toll anomaly at ${plaza.name} (${vc.regNo})`, body: flags.map((f) => TOLL_FLAG_LABEL[f]).join('; '), severity: 'WARNING', link: '/tolls' }, ['OWNER', 'ADMIN', 'FINANCE']);
  }
  // A plaza read is independent location evidence: fill GPS gaps on the active trip.
  if (trip) {
    const t = await sql.one<TripRow & { last_ping_at: Date | null }>(`SELECT * FROM exec.trips WHERE id = $1`, [trip.id]);
    if (!t.last_ping_at || new Date(t.last_ping_at).getTime() < new Date(b.txnAt).getTime() - 30 * 60_000) {
      await ingestTelemetry(sql, t, b.vehicleId, vc.orgId, [{ lat: plaza.lat, lon: plaza.lon, recordedAt: b.txnAt }], 'FASTAG').catch(() => undefined);
    }
  }
  return { id: row.id, duplicate: false, flags };
}

// Issuer feed simulation for active trips: a debit is posted when the trip's progress passes each plaza on the route.
export async function scanTollCrossings(): Promise<number> {
  return S.db.system(async (sql) => {
    const trips = await sql.query<TripRow & { progress_pct: number; distance_km: number; origin_lat: number; origin_lon: number; dest_lat: number; dest_lon: number; started_at: Date | null; planned_pickup_at: Date; planned_delivery_at: Date }>(
      `SELECT * FROM exec.trips WHERE state IN ('IN_TRANSIT','UNLOADING_DOCK') AND progress_pct > 0`,
    );
    let n = 0;
    for (const t of trips) {
      const cls = vehicleClass(t.load.vehicleClass ?? 'MCV_19FT');
      const est = estimateTolls({ lat: t.origin_lat, lon: t.origin_lon }, { lat: t.dest_lat, lon: t.dest_lon }, cls.axles, cls.gvwKg);
      const travelled = (Number(t.progress_pct) / 100) * Number(t.distance_km);
      for (const p of est.plazas) {
        if (p.kmFromOrigin > travelled) break;
        const readerRef = `${t.id}:${p.code}`;
        const exists = await sql.maybe(`SELECT 1 FROM toll.transactions WHERE reader_ref = $1`, [readerRef]);
        if (exists) continue;
        const started = t.started_at ?? t.planned_pickup_at;
        const frac = Number(t.distance_km) ? p.kmFromOrigin / Number(t.distance_km) : 0;
        const plannedMs = new Date(t.planned_delivery_at as unknown as string).getTime() - new Date(t.planned_pickup_at as unknown as string).getTime();
        const at = new Date(Math.min(Date.now(), new Date(started as unknown as string).getTime() + frac * Math.max(plannedMs, 3_600_000)));
        await recordTollDebit(sql, { vehicleId: t.vehicle_id, plazaCode: p.code, txnAt: at.toISOString(), readerRef, tripId: t.id });
        n++;
      }
    }
    return n;
  });
}

export async function disputeToll(sql: Sql, actor: Actor, txnId: string, reason: string) {
  const t = await sql.maybe<{ id: string; org_id: string; status: string; reader_ref: string; account_id: string | null; flags: string[] }>(`SELECT * FROM toll.transactions WHERE id = $1 FOR UPDATE`, [txnId]);
  if (!t || (t.org_id !== actor.orgId && !actor.isPlatform)) throw notFound('Toll transaction');
  if (t.status !== 'POSTED') throw conflict('ALREADY_DISPUTED', `This debit is already ${t.status.toLowerCase()}`);
  const acct = t.account_id ? await sql.maybe<{ tag_id: string }>(`SELECT tag_id FROM toll.fastag_accounts WHERE id = $1`, [t.account_id]) : null;
  const r = await S.adapters.fastag.raiseDispute(acct?.tag_id ?? 'UNLINKED', t.reader_ref, reason);
  if (!r.ok) throw unprocessable('DISPUTE_FAILED', 'The issuer bank is not reachable — try again shortly');
  await sql.query(`UPDATE toll.transactions SET status = 'DISPUTED', dispute_ref = $2, dispute_reason = $3, disputed_at = now() WHERE id = $1`, [txnId, r.disputeRef, reason]);
  await audit(sql, actor, { action: 'toll.disputed', entityType: 'toll_txn', entityId: txnId, data: { reason, flags: t.flags } });
  return { disputeRef: r.disputeRef };
}

// Issuer chargeback outcome (simulated: flagged debits older than 2 days are refunded).
export async function settleTollDisputes(): Promise<number> {
  return S.db.system(async (sql) => {
    const due = await sql.query<{ id: string; account_id: string | null; amount_minor: number; flags: string[] }>(`SELECT id, account_id, amount_minor, flags FROM toll.transactions WHERE status = 'DISPUTED' AND disputed_at < now() - interval '2 days'`);
    for (const d of due) {
      const refund = d.flags.length > 0;
      await sql.query(`UPDATE toll.transactions SET status = $2, resolved_at = now() WHERE id = $1`, [d.id, refund ? 'REFUNDED' : 'REJECTED']);
      if (refund && d.account_id) await sql.query(`UPDATE toll.fastag_accounts SET balance_minor = balance_minor + $2 WHERE id = $1`, [d.account_id, d.amount_minor]);
    }
    return due.length;
  });
}

export async function syncTagStatuses(): Promise<number> {
  return S.db.system(async (sql) => {
    const accts = await sql.query<{ id: string; org_id: string; tag_id: string; status: string; vehicle_id: string }>(`SELECT id, org_id, tag_id, status, vehicle_id FROM toll.fastag_accounts WHERE status <> 'CLOSED'`);
    let changed = 0;
    for (const a of accts) {
      const s = await S.adapters.fastag.tagStatus(a.tag_id);
      if (s.status === 'UNAVAILABLE') continue;
      const next = s.status === 'BLACKLISTED' || s.status === 'HOTLISTED' ? s.status : a.status === 'LOW_BALANCE' ? 'LOW_BALANCE' : 'ACTIVE';
      if (next !== a.status) {
        changed++;
        await sql.query(`UPDATE toll.fastag_accounts SET status = $2, last_synced_at = now() WHERE id = $1`, [a.id, next]);
        if (next === 'BLACKLISTED') {
          const v = await sql.one<{ registration_no: string }>(`SELECT registration_no FROM fleet.vehicles WHERE id = $1`, [a.vehicle_id]);
          await notifyOrg(sql, a.org_id, { template: 'fastag.blacklisted', title: `FASTag blacklisted: ${v.registration_no}`, body: `${'reason' in s && s.reason ? s.reason : 'Issuer flagged the tag'}. Without a valid tag the truck pays double toll in cash.`, severity: 'CRITICAL', link: '/tolls' }, ['OWNER', 'ADMIN', 'DISPATCHER']);
        }
      } else await sql.query(`UPDATE toll.fastag_accounts SET last_synced_at = now() WHERE id = $1`, [a.id]);
    }
    return changed;
  });
}

export async function tollOverview(sql: Sql, orgId: string) {
  const accounts = await sql.query(
    `SELECT a.*, v.registration_no, v.vehicle_class, (SELECT coalesce(sum(t.amount_minor), 0)::bigint FROM toll.transactions t WHERE t.vehicle_id = a.vehicle_id AND t.txn_at > date_trunc('month', now())) AS spend_month
       FROM toll.fastag_accounts a JOIN fleet.vehicles v ON v.id = a.vehicle_id WHERE a.org_id = $1 ORDER BY v.registration_no`,
    [orgId],
  );
  const unlinked = await sql.query(`SELECT v.id, v.registration_no, v.vehicle_class FROM fleet.vehicles v WHERE v.org_id = $1 AND v.status <> 'REMOVED' AND NOT EXISTS (SELECT 1 FROM toll.fastag_accounts a WHERE a.vehicle_id = v.id) ORDER BY v.registration_no`, [orgId]);
  const txns = await sql.query(`SELECT t.*, v.registration_no, tr.ref AS trip_ref FROM toll.transactions t JOIN fleet.vehicles v ON v.id = t.vehicle_id LEFT JOIN exec.trips tr ON tr.id = t.trip_id WHERE t.org_id = $1 ORDER BY t.txn_at DESC LIMIT 300`, [orgId]);
  const stats = await sql.one(
    `SELECT coalesce(sum(amount_minor) FILTER (WHERE txn_at > date_trunc('month', now())), 0)::bigint AS spend_month,
            count(*) FILTER (WHERE cardinality(flags) > 0 AND status = 'POSTED')::int AS anomalies_open,
            coalesce(sum(amount_minor) FILTER (WHERE status = 'REFUNDED'), 0)::bigint AS recovered,
            coalesce(sum(amount_minor) FILTER (WHERE status = 'DISPUTED'), 0)::bigint AS under_dispute
       FROM toll.transactions WHERE org_id = $1`,
    [orgId],
  );
  const byTrip = await sql.query(`SELECT tr.id, tr.ref, count(*)::int AS plazas, sum(t.amount_minor)::bigint AS amount FROM toll.transactions t JOIN exec.trips tr ON tr.id = t.trip_id WHERE t.org_id = $1 GROUP BY tr.id, tr.ref ORDER BY max(t.txn_at) DESC LIMIT 30`, [orgId]);
  const recharges = await sql.query(`SELECT r.*, v.registration_no FROM toll.recharges r JOIN toll.fastag_accounts a ON a.id = r.account_id JOIN fleet.vehicles v ON v.id = a.vehicle_id WHERE r.org_id = $1 ORDER BY r.created_at DESC LIMIT 50`, [orgId]);
  return { accounts, unlinked, txns, stats, byTrip, recharges };
}
