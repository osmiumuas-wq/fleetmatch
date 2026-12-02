import { formatMoney, TRIP_STATE_LABEL, type TripState } from '@fleetmatch/shared';

export const money = (m: number | null | undefined, opts: { compact?: boolean; decimals?: boolean } = {}) => formatMoney(m ?? null, 'INR', opts);

export function dateTime(d: string | Date | null | undefined, opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) {
  if (!d) return '—';
  return new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', ...opts });
}

export function dateOnly(d: string | Date | null | undefined) {
  return dateTime(d, { day: 'numeric', month: 'short', year: 'numeric' });
}

export function ago(d: string | Date | null | undefined) {
  if (!d) return '—';
  const s = Math.round((Date.now() - new Date(d).getTime()) / 1000);
  const abs = Math.abs(s);
  const fmt = (n: number, u: string) => `${n} ${u}${n === 1 ? '' : 's'}`;
  const v = abs < 60 ? fmt(abs, 'sec') : abs < 3600 ? fmt(Math.round(abs / 60), 'min') : abs < 86400 ? fmt(Math.round(abs / 3600), 'hour') : fmt(Math.round(abs / 86400), 'day');
  return s >= 0 ? `${v} ago` : `in ${v}`;
}

export function duration(minutes: number | null | undefined) {
  if (minutes === null || minutes === undefined) return '—';
  const h = Math.floor(minutes / 60);
  const m = Math.round(minutes % 60);
  if (h >= 24) return `${Math.floor(h / 24)}d ${h % 24}h`;
  return h ? `${h}h ${m}m` : `${m}m`;
}

export const km = (n: number | null | undefined) => (n === null || n === undefined ? '—' : `${Math.round(n).toLocaleString('en-IN')} km`);
export const kg = (n: number | null | undefined) => (n === null || n === undefined ? '—' : n >= 1000 ? `${(n / 1000).toFixed(n % 1000 ? 1 : 0)} t` : `${n} kg`);
export const pct = (n: number | null | undefined, digits = 0) => (n === null || n === undefined || Number.isNaN(n) ? '—' : `${n.toFixed(digits)}%`);
export const titleCase = (s: string | null | undefined) => (s ?? '').toLowerCase().replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
export const stateLabel = (s: string) => TRIP_STATE_LABEL[s as TripState] ?? titleCase(s);

const MILESTONE: Record<string, string> = { LEO: 'Let export order (LEO)', OOC: 'Out of charge (OOC)', DO_ISSUED: 'Delivery order issued', BE_FILED: 'Bill of entry filed', GATE_IN_PORT: 'Gate-in at port', GATE_OUT_PORT: 'Gate-out from port', EMPTY_PICKUP: 'Empty picked up', EMPTY_RETURNED: 'Empty returned', RAIL_ARRIVED_ICD: 'Rail arrived at ICD' };
export const milestoneLabel = (e: string) => MILESTONE[e] ?? titleCase(e);
