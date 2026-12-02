// Cold chain: reefer temperature readings per trip, live excursion and door alerts, and a cold-chain certificate.

import { DOOR_OPEN_ALERT_MIN, MOVING_TRIP_STATES, SENSOR_SILENT_MIN, TEMP_GRACE_MIN, coldChainSummary, doorOpenMinutes, excursions, thinReadings } from '@fleetmatch/shared';
import type { Sql } from '../db/client.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import type { Actor } from '../platform/actor.ts';
import { notifyOrg } from '../platform/notify.ts';
import { renderGeneric } from './documents.ts';
import { raiseException, tripEvent } from './exec.ts';

type Row = Record<string, any>;
export interface ReadingIn { recordedAt: string; tempC: number; setpointC?: number | null; doorOpen?: boolean }

async function coldTrip(sql: Sql, tripId: string) {
  const t = await sql.maybe<Row>(
    `SELECT t.id, t.ref, t.state, t.shipper_org_id, t.carrier_org_id, t.driver_id, t.vehicle_id, t.departed_at, t.delivered_at, s.temp_min_c, s.temp_max_c, s.body_type, s.commodity, s.ref AS shipment_ref,
            s.origin_code, s.dest_code, v.registration_no
       FROM exec.trips t JOIN freight.shipments s ON s.id = t.shipment_id LEFT JOIN fleet.vehicles v ON v.id = t.vehicle_id WHERE t.id = $1`,
    [tripId],
  );
  if (!t) throw notFound('Trip');
  const min = t.temp_min_c === null ? null : Number(t.temp_min_c);
  const max = t.temp_max_c === null ? null : Number(t.temp_max_c);
  return { t, min, max, cold: min !== null || max !== null || t.body_type === 'REEFER' };
}

// Who may post readings: the carrier running the trip (sensor gateway or fleet desk) or its assigned driver.
export function assertCanPost(actor: Actor, t: Row) {
  const ok = actor.isPlatform || (t.carrier_org_id === actor.orgId && (actor.role !== 'DRIVER' || t.driver_id === actor.driverId));
  if (!ok) throw notFound('Trip');
}

export async function ingestTemperatures(sql: Sql, actor: Actor, tripId: string, readings: ReadingIn[], source: 'SENSOR' | 'DRIVER' | 'SIM') {
  const { t, min, max, cold } = await coldTrip(sql, tripId);
  assertCanPost(actor, t);
  if (!cold) throw badRequest('NOT_TEMPERATURE_CONTROLLED', 'This load has no temperature range');
  if (['SETTLED', 'CANCELLED_ABORTED', 'AUDITED_3WAY'].includes(t.state)) throw conflict('TRIP_CLOSED', 'The trip is closed');
  const future = Date.now() + 5 * 60_000;
  let accepted = 0;
  for (const r of readings) {
    const at = Date.parse(r.recordedAt);
    if (!Number.isFinite(at) || at > future) continue;
    const ins = await sql.query(
      `INSERT INTO exec.temperature_readings (org_id, trip_id, vehicle_id, recorded_at, temp_c, setpoint_c, door_open, source) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (trip_id, recorded_at, source) DO NOTHING RETURNING id`,
      [t.carrier_org_id, tripId, t.vehicle_id, new Date(at).toISOString(), Math.round(r.tempC * 10) / 10, r.setpointC ?? null, !!r.doorOpen, source],
    );
    accepted += ins.length;
  }
  if (accepted) await evaluate(sql, t, min, max);
  return { accepted, ignored: readings.length - accepted };
}

// Raises at most one open alert of each kind per trip; the alert stays open until someone acknowledges it.
async function evaluate(sql: Sql, t: Row, min: number | null, max: number | null) {
  const rs = await readingsOf(sql, t.id, new Date(Date.now() - 6 * 3_600_000));
  const ex = excursions(rs, min, max);
  const live = ex.find((e) => e.ongoing && e.breach);
  const parties = [t.shipper_org_id, t.carrier_org_id];
  if (live) {
    const title = `${t.ref}: ${live.kind === 'HIGH' ? 'too warm' : 'too cold'} for ${live.minutes} min (peak ${live.peakC}°C, range ${min ?? '—'} to ${max ?? '—'}°C)`;
    const id = await raiseException(sql, t.id, { kind: 'TEMP_EXCURSION', severity: 'HIGH', title, dedupe: true, detail: { peakC: live.peakC, minutes: live.minutes, kind: live.kind, minC: min, maxC: max } });
    if (id) for (const org of parties) await notifyOrg(sql, org, { template: 'coldchain.excursion', title, body: 'Check the reefer set point, genset fuel and door seals now. The excursion is recorded on the cold-chain certificate.', severity: 'CRITICAL', link: `/trips/${t.id}` });
  } else {
    const last = ex[ex.length - 1];
    const open = await sql.maybe(`SELECT 1 FROM exec.exceptions WHERE trip_id = $1 AND kind = 'TEMP_EXCURSION' AND status <> 'RESOLVED'`, [t.id]);
    if (open && last && !last.ongoing) {
      const done = await sql.maybe(`SELECT 1 FROM exec.trip_events WHERE trip_id = $1 AND kind = 'NOTE' AND detail->>'coldRecoveredAt' = $2`, [t.id, String(last.end)]);
      if (!done) await tripEvent(sql, t.id, { kind: 'NOTE', title: `Temperature back in range after ${last.minutes} min`, actorType: 'SYSTEM', detail: { coldRecoveredAt: String(last.end) } });
    }
  }
  const door = doorOpenMinutes(rs);
  if (door > DOOR_OPEN_ALERT_MIN && t.state === 'IN_TRANSIT') {
    await raiseException(sql, t.id, { kind: 'REEFER_DOOR_OPEN', severity: 'MEDIUM', title: `${t.ref}: reefer door open for ${door} min while in transit`, dedupe: true, detail: { minutes: door } });
  }
}

async function readingsOf(sql: Sql, tripId: string, since?: Date) {
  const rows = await sql.query<{ recorded_at: Date; temp_c: string; setpoint_c: string | null; door_open: boolean; source: string }>(
    `SELECT recorded_at, temp_c, setpoint_c, door_open, source FROM exec.temperature_readings WHERE trip_id = $1 ${since ? 'AND recorded_at >= $2' : ''} ORDER BY recorded_at`,
    since ? [tripId, since.toISOString()] : [tripId],
  );
  return rows.map((r) => ({ at: r.recorded_at, tempC: Number(r.temp_c), setpointC: r.setpoint_c === null ? null : Number(r.setpoint_c), doorOpen: r.door_open, source: r.source }));
}

export async function coldChain(sql: Sql, tripId: string) {
  const { t, min, max, cold } = await coldTrip(sql, tripId);
  const rs = await readingsOf(sql, tripId);
  const now = t.delivered_at ? new Date(t.delivered_at).getTime() : Date.now();
  const sum = coldChainSummary(rs, min, max, now);
  const last = rs[rs.length - 1] ?? null;
  const silentMin = last && !t.delivered_at ? Math.round((Date.now() - new Date(last.at).getTime()) / 60_000) : 0;
  return {
    cold,
    trip: { id: t.id, ref: t.ref, state: t.state, vehicle: t.registration_no, commodity: t.commodity },
    range: { minC: min, maxC: max },
    graceMin: TEMP_GRACE_MIN,
    ...sum,
    last: last ? { at: last.at, tempC: last.tempC, setpointC: last.setpointC, doorOpen: last.doorOpen, source: last.source } : null,
    sensorSilent: silentMin > SENSOR_SILENT_MIN && MOVING_TRIP_STATES.includes(t.state) ? silentMin : 0,
    readings: rs.length,
    series: thinReadings(rs, 360, min, max).map((r) => ({ at: new Date(r.at).getTime(), tempC: r.tempC, doorOpen: r.doorOpen })),
  };
}

const fmt = (ms: number | Date) => new Date(ms).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false });

export async function coldChainCertificate(sql: Sql, tripId: string) {
  const c = await coldChain(sql, tripId);
  if (!c.cold) throw badRequest('NOT_TEMPERATURE_CONTROLLED', 'This load has no temperature range');
  if (!c.readings) throw conflict('NO_READINGS', 'No temperature readings recorded for this trip yet');
  const verdictText = { PASS: 'PASS — stayed within range', WATCH: `PASS WITH NOTES — brief excursions under ${c.graceMin} min`, FAIL: 'FAIL — excursion beyond tolerance', NO_DATA: 'NO DATA' }[c.verdict];
  const pdf = await renderGeneric({
    title: `Cold-chain certificate ${c.trip.ref}`,
    subtitle: `${c.trip.commodity ?? 'Temperature-controlled cargo'} · ${c.trip.vehicle ?? ''} · range ${c.range.minC ?? '—'}°C to ${c.range.maxC ?? '—'}°C`,
    sections: [
      { banner: { text: verdictText, fill: c.verdict === 'FAIL' ? '#b91c1c' : c.verdict === 'WATCH' ? '#b45309' : '#15803d' } },
      {
        heading: 'Summary',
        rows: [
          ['Readings', `${c.readings}`],
          ['Time in range', c.timeInRangePct === null ? '—' : `${c.timeInRangePct}%`],
          ['Mean kinetic temperature', c.mktC === null ? '—' : `${c.mktC}°C (ΔH/R = 10,000 K)`],
          ['Lowest / highest / average', `${c.minC}°C / ${c.maxC}°C / ${c.avgC}°C`],
          ['Excursions', `${c.excursions.length} (${c.excursions.filter((e) => e.breach).length} beyond ${c.graceMin} min tolerance)`],
          ['Sensor gaps over 30 min', `${c.gaps.length}`],
        ],
      },
      c.excursions.length
        ? { heading: 'Excursions', table: { columns: ['From (IST)', 'To (IST)', 'Minutes', 'Type', 'Peak °C', 'Beyond tolerance'], widths: [95, 95, 60, 70, 70, 125], rows: c.excursions.map((e) => [fmt(e.start), fmt(e.end), String(e.minutes), e.kind === 'HIGH' ? 'Too warm' : 'Too cold', String(e.peakC), e.breach ? 'Yes' : 'No']) } }
        : { text: 'No excursions recorded.' },
      { text: 'Built from timestamped readings stored on FleetMatch (sensor, simulator or driver-logged). Mean kinetic temperature follows the USP <1079> convention. Receivers should still check product temperature on arrival.', signatures: ['Carrier', 'Receiver'] },
    ],
    footer: `Generated ${fmt(Date.now())} IST · FleetMatch cold chain`,
  });
  return { pdf, filename: `cold-chain-${c.trip.ref}.pdf`, number: c.trip.ref };
}
