// TrustGraph Ω (Division 19): ratings, explainable trust scores and appeals.
// Scores are a transparent sum of named components — never an opaque model deciding someone's livelihood.

import type { Sql } from '../db/client.ts';
import { conflict, forbidden, notFound } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { notifyOrg } from '../platform/notify.ts';
import { S } from '../platform/services.ts';

export interface TrustComponent {
  key: string;
  label: string;
  points: number;
  detail: string;
}

export async function trustBreakdown(sql: Sql, orgId: string): Promise<{ score: number; components: TrustComponent[] }> {
  const org = await sql.one<{ type: string; kyc_status: string; created_at: Date; rating_avg: number | null; rating_count: number }>(`SELECT type, kyc_status, created_at, rating_avg, rating_count FROM core.orgs WHERE id = $1`, [orgId]);
  const c: TrustComponent[] = [{ key: 'base', label: 'Base score', points: 50, detail: 'Every verified organisation starts at 50' }];
  c.push({ key: 'kyc', label: 'Business verification', points: org.kyc_status === 'VERIFIED' ? 10 : 0, detail: org.kyc_status === 'VERIFIED' ? 'PAN/GSTIN verified' : 'Complete PAN/GSTIN verification to earn +10' });
  if (org.type === 'CARRIER' || org.type === 'BROKER') {
    const docs = await sql.one<{ total: number; ok: number }>(
      `SELECT count(*)::int AS total, count(*) FILTER (WHERE NOT EXISTS (
          SELECT 1 FROM trust.credentials c WHERE c.subject_type = 'VEHICLE' AND c.subject_id = v.id AND (c.status NOT IN ('VERIFIED') OR c.valid_to < current_date)))::int AS ok
         FROM fleet.vehicles v WHERE v.org_id = $1 AND v.status = 'ACTIVE'`,
      [orgId],
    );
    const share = docs.total ? docs.ok / docs.total : 0;
    c.push({ key: 'fleet_docs', label: 'Fleet documents in order', points: Math.round(share * 10), detail: `${docs.ok}/${docs.total} active vehicles fully verified and unexpired` });
  }
  const perf = await sql.one<{ n: number; on_time: number }>(
    `SELECT count(*)::int AS n, count(*) FILTER (WHERE (sla->>'deliveryOnTime')::boolean)::int AS on_time FROM exec.trips
      WHERE (carrier_org_id = $1 OR shipper_org_id = $1) AND delivered_at > now() - interval '90 days' AND sla ? 'deliveryOnTime'`,
    [orgId],
  );
  if (perf.n >= 3) {
    const rate = perf.on_time / perf.n;
    c.push({ key: 'on_time', label: 'On-time delivery (90 days)', points: Math.max(-15, Math.min(15, Math.round((rate - 0.85) * 60))), detail: `${Math.round(rate * 100)}% of ${perf.n} trips on time (penalty-exempt halts excluded)` });
  } else c.push({ key: 'on_time', label: 'On-time delivery (90 days)', points: 0, detail: 'Fewer than 3 delivered trips — neutral' });
  if (org.rating_count >= 3 && org.rating_avg !== null) {
    c.push({ key: 'ratings', label: 'Counterparty ratings', points: Math.max(-12, Math.min(12, Math.round((Number(org.rating_avg) - 3.5) * 8))), detail: `${Number(org.rating_avg).toFixed(2)}★ from ${org.rating_count} ratings` });
  } else c.push({ key: 'ratings', label: 'Counterparty ratings', points: 0, detail: 'Not enough ratings yet — neutral' });
  const ev = await sql.one<{ s: number; n: number }>(`SELECT coalesce(sum(delta), 0)::int AS s, count(*)::int AS n FROM trust.trust_events WHERE org_id = $1 AND subject_type = 'ORG' AND status = 'ACTIVE' AND created_at > now() - interval '180 days'`, [orgId]);
  c.push({ key: 'events', label: 'Incidents (180 days, appealable)', points: Math.max(-30, ev.s), detail: ev.n ? `${ev.n} recorded event(s): disputes lost, withdrawals, expired documents, confirmed risk` : 'No adverse events' });
  const months = Math.floor((Date.now() - new Date(org.created_at).getTime()) / (30 * 86400_000));
  c.push({ key: 'tenure', label: 'Time on platform', points: Math.min(5, months), detail: `${months} month(s)` });
  const vol = await sql.one<{ n: number }>(`SELECT count(*)::int AS n FROM exec.trips WHERE (carrier_org_id = $1 OR shipper_org_id = $1) AND state = 'SETTLED'`, [orgId]);
  c.push({ key: 'volume', label: 'Completed trips', points: vol.n >= 25 ? 5 : vol.n >= 10 ? 3 : vol.n >= 3 ? 1 : 0, detail: `${vol.n} settled trip(s)` });
  const score = Math.max(0, Math.min(100, c.reduce((s, x) => s + x.points, 0)));
  return { score, components: c };
}

export async function recomputeTrustScores(): Promise<number> {
  return S.db.system(async (sql) => {
    const orgs = await sql.query<{ id: string }>(`SELECT id FROM core.orgs WHERE type <> 'PLATFORM'`);
    for (const o of orgs) {
      const { score } = await trustBreakdown(sql, o.id);
      await sql.query(`UPDATE core.orgs SET trust_score = $2 WHERE id = $1 AND trust_score <> $2`, [o.id, score]);
    }
    return orgs.length;
  });
}

export async function rateTrip(sql: Sql, actor: Actor, tripId: string, b: { rateeType: 'ORG' | 'DRIVER'; stars: number; tags?: string[]; comment?: string }) {
  const t = await sql.maybe<{ id: string; state: string; shipper_org_id: string; carrier_org_id: string; driver_id: string }>(`SELECT id, state, shipper_org_id, carrier_org_id, driver_id FROM exec.trips WHERE id = $1`, [tripId]);
  if (!t) throw notFound('Trip');
  if (![t.shipper_org_id, t.carrier_org_id].includes(actor.orgId)) throw forbidden('Only trip parties can rate');
  if (!['DELIVERED_CLEAN', 'DELIVERED_EXCEPTION', 'AUDITED_3WAY', 'DISPUTED_HOLD', 'SETTLED'].includes(t.state)) throw conflict('NOT_DELIVERED', 'Rate after delivery');
  const isShipper = actor.orgId === t.shipper_org_id;
  if (b.rateeType === 'DRIVER' && !isShipper) throw forbidden('Only the shipper rates the driver');
  const rateeOrg = isShipper ? t.carrier_org_id : t.shipper_org_id;
  const rateeId = b.rateeType === 'DRIVER' ? t.driver_id : rateeOrg;
  await sql.query(
    `INSERT INTO trust.ratings (context_type, context_id, rater_org_id, rater_user_id, ratee_type, ratee_id, ratee_org_id, stars, tags, comment) VALUES ('TRIP', $1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (context_type, context_id, rater_org_id, ratee_type, ratee_id) DO UPDATE SET stars = EXCLUDED.stars, tags = EXCLUDED.tags, comment = EXCLUDED.comment`,
    [tripId, actor.orgId, actor.userId, b.rateeType, rateeId, rateeOrg, b.stars, b.tags ?? [], b.comment ?? null],
  );
  if (b.rateeType === 'ORG') {
    await sql.query(`UPDATE core.orgs o SET rating_avg = r.a, rating_count = r.n FROM (SELECT avg(stars)::numeric(3,2) AS a, count(*)::int AS n FROM trust.ratings WHERE ratee_type = 'ORG' AND ratee_id = $1) r WHERE o.id = $1`, [rateeId]);
  } else {
    await sql.query(`UPDATE fleet.drivers d SET rating_avg = r.a, rating_count = r.n FROM (SELECT avg(stars)::numeric(3,2) AS a, count(*)::int AS n FROM trust.ratings WHERE ratee_type = 'DRIVER' AND ratee_id = $1) r WHERE d.id = $1`, [rateeId]);
  }
}

export async function fileAppeal(sql: Sql, actor: Actor, eventId: string, reason: string) {
  const ev = await sql.maybe<{ id: string; org_id: string; kind: string; status: string }>(`SELECT id, org_id, kind, status FROM trust.trust_events WHERE id = $1`, [eventId]);
  if (!ev || ev.org_id !== actor.orgId) throw notFound('Trust event');
  if (ev.status !== 'ACTIVE') throw conflict('ALREADY_APPEALED', 'This event is already under appeal or reversed');
  await sql.query(`UPDATE trust.trust_events SET status = 'UNDER_APPEAL' WHERE id = $1`, [eventId]);
  const row = await sql.one<{ id: string }>(`INSERT INTO trust.appeals (org_id, event_id, subject, reason, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [actor.orgId, eventId, ev.kind, reason, actor.userId]);
  await notifyOrg(sql, S.platformOrgId, { template: 'appeal.filed', title: `Trust appeal from ${actor.orgName}`, body: `${ev.kind}: ${reason.slice(0, 140)}`, severity: 'INFO', link: '/ops/risk' }, ['ADMIN', 'RISK', 'OPS']);
  return { id: row.id };
}

export async function decideAppeal(sql: Sql, actor: Actor, appealId: string, accept: boolean, resolution: string) {
  const a = await sql.maybe<{ id: string; org_id: string; event_id: string; status: string }>(`SELECT * FROM trust.appeals WHERE id = $1 FOR UPDATE`, [appealId]);
  if (!a) throw notFound('Appeal');
  if (a.status !== 'OPEN') throw conflict('APPEAL_CLOSED', 'Appeal already decided');
  await sql.query(`UPDATE trust.appeals SET status = $2, resolution = $3, resolved_by = $4, resolved_at = now() WHERE id = $1`, [appealId, accept ? 'ACCEPTED' : 'REJECTED', resolution, actor.userId]);
  await sql.query(`UPDATE trust.trust_events SET status = $2 WHERE id = $1`, [a.event_id, accept ? 'REVERSED' : 'ACTIVE']);
  const { score } = await trustBreakdown(sql, a.org_id);
  await sql.query(`UPDATE core.orgs SET trust_score = $2 WHERE id = $1`, [a.org_id, score]);
  await notifyOrg(sql, a.org_id, { template: 'appeal.decided', title: `Appeal ${accept ? 'accepted' : 'rejected'}`, body: resolution, severity: accept ? 'SUCCESS' : 'INFO', link: '/settings/trust' });
  await audit(sql, actor, { action: accept ? 'appeal.accepted' : 'appeal.rejected', entityType: 'appeal', entityId: appealId, orgId: a.org_id, data: { resolution } });
}
