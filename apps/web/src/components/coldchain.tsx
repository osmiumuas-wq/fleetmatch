// Cold chain on the trip page: live reefer temperature against the agreed range, excursions, time in range,
// mean kinetic temperature and the certificate. Carriers can log a reading taken from the reefer display.

import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, DoorOpen, FileText, Snowflake, Thermometer } from 'lucide-react';
import { api } from '../lib/api';
import { useAction } from '../lib/hooks';
import { dateTime } from '../lib/format';
import { Badge, Button, Callout, Card, Field, Grid, Input, Loading, Modal, Stat, Table } from './ui';
import { SERIES } from './charts';

type Any = Record<string, any>;
const hm = (ms: number) => new Date(ms).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
const VERDICT: Record<string, { tone: 'good' | 'warn' | 'bad' | 'neutral'; label: string }> = {
  PASS: { tone: 'good', label: 'In range' },
  WATCH: { tone: 'warn', label: 'Brief excursions' },
  FAIL: { tone: 'bad', label: 'Excursion beyond tolerance' },
  NO_DATA: { tone: 'neutral', label: 'No readings yet' },
};

export function TempChart({ series, minC, maxC, height = 220 }: { series: Array<{ at: number; tempC: number; doorOpen?: boolean }>; minC: number | null; maxC: number | null; height?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  if (!series.length) return <div className="py-10 text-center text-sm text-ink-3">No readings yet</div>;
  const width = 640;
  const pad = { l: 40, r: 10, t: 10, b: 24 };
  const temps = series.map((s) => s.tempC);
  const lo = Math.floor(Math.min(...temps, minC ?? Infinity, maxC ?? Infinity) - 2);
  const hi = Math.ceil(Math.max(...temps, maxC ?? -Infinity, minC ?? -Infinity) + 2);
  const t0 = series[0]!.at;
  const t1 = Math.max(series[series.length - 1]!.at, t0 + 60_000);
  const x = (t: number) => pad.l + ((t - t0) / (t1 - t0)) * (width - pad.l - pad.r);
  const y = (c: number) => pad.t + ((hi - c) / (hi - lo)) * (height - pad.t - pad.b);
  const out = (c: number) => (maxC !== null && c > maxC) || (minC !== null && c < minC);
  const path = series.map((s, i) => `${i ? 'L' : 'M'}${x(s.at).toFixed(1)},${y(s.tempC).toFixed(1)}`).join('');
  const yTicks = Array.from(new Set([lo, minC, maxC, hi].filter((v): v is number => v !== null)));
  const xTicks = Array.from({ length: 5 }, (_, i) => t0 + ((t1 - t0) * i) / 4);
  const h = hover !== null ? series[hover] : null;
  const onMove = (e: React.PointerEvent) => {
    const r = ref.current!.getBoundingClientRect();
    const t = t0 + (((e.clientX - r.left) / r.width) * width - pad.l) / (width - pad.l - pad.r) * (t1 - t0);
    let best = 0;
    for (let i = 1; i < series.length; i++) if (Math.abs(series[i]!.at - t) < Math.abs(series[best]!.at - t)) best = i;
    setHover(best);
  };
  return (
    <div ref={ref} className="relative w-full touch-none" onPointerMove={onMove} onPointerLeave={() => setHover(null)}>
      <svg viewBox={`0 0 ${width} ${height}`} className="h-auto w-full" role="img" aria-label={`Reefer temperature, ${series.length} readings, range ${minC ?? '—'} to ${maxC ?? '—'} °C`}>
        {minC !== null && maxC !== null && <rect x={pad.l} y={y(maxC)} width={width - pad.l - pad.r} height={y(minC) - y(maxC)} fill="#16a34a" opacity={0.08} />}
        {yTicks.map((v) => (
          <g key={v}>
            <line x1={pad.l} x2={width - pad.r} y1={y(v)} y2={y(v)} stroke={v === minC || v === maxC ? '#16a34a' : '#e8eaee'} strokeDasharray={v === minC || v === maxC ? '4 3' : undefined} strokeWidth={1} />
            <text x={pad.l - 6} y={y(v) + 3.5} textAnchor="end" fontSize={10} fill="#64748b">{v}°</text>
          </g>
        ))}
        {xTicks.map((t) => <text key={t} x={x(t)} y={height - 6} textAnchor="middle" fontSize={10} fill="#64748b">{hm(t)}</text>)}
        <path d={path} fill="none" stroke={SERIES[0]} strokeWidth={2} strokeLinejoin="round" />
        {series.map((s, i) => (out(s.tempC) ? <circle key={i} cx={x(s.at)} cy={y(s.tempC)} r={3.5} fill="#dc2626" stroke="#fff" strokeWidth={1.5} /> : null))}
        {h && <><line x1={x(h.at)} x2={x(h.at)} y1={pad.t} y2={height - pad.b} stroke="#94a3b8" strokeWidth={1} /><circle cx={x(h.at)} cy={y(h.tempC)} r={4.5} fill={out(h.tempC) ? '#dc2626' : SERIES[0]} stroke="#fff" strokeWidth={2} /></>}
      </svg>
      {h && (
        <div className="pointer-events-none absolute z-10 -translate-x-1/2 -translate-y-full rounded-lg bg-ink px-2.5 py-1.5 text-xs text-white shadow-lg" style={{ left: `${(x(h.at) / width) * 100}%`, top: `${(y(h.tempC) / height) * 100}%` }}>
          <div className="font-semibold tabular">{h.tempC}°C{h.doorOpen ? ' · door open' : ''}</div>
          <div className="text-slate-300">{hm(h.at)}{out(h.tempC) ? ' · out of range' : ''}</div>
        </div>
      )}
    </div>
  );
}

export function ColdChainPanel({ tripId, canLog }: { tripId: string; canLog: boolean }) {
  const [log, setLog] = useState(false);
  const q = useQuery({ queryKey: ['cold-chain', tripId], queryFn: () => api.get<Any>(`/api/v1/trips/${tripId}/cold-chain`), refetchInterval: 30_000 });
  if (q.isLoading) return <Loading />;
  const c = q.data!;
  const v = VERDICT[c.verdict] ?? VERDICT.NO_DATA!;
  const live = (c.excursions as Any[]).find((e) => e.ongoing && e.breach);
  return (
    <div className="space-y-4">
      {live && <Callout tone="bad" icon={<AlertTriangle size={18} />} title={`${live.kind === 'HIGH' ? 'Too warm' : 'Too cold'} for ${live.minutes} min — peak ${live.peakC}°C`}>Check the reefer set point, genset fuel and door seals. Both the shipper and the carrier have been alerted.</Callout>}
      {c.sensorSilent > 0 && <Callout tone="warn" title={`No temperature reading for ${c.sensorSilent} min`}>The probe or gateway may be offline. Ask the driver to read the reefer display and log it.</Callout>}
      {c.doorOpenMin > 10 && <Callout tone="warn" icon={<DoorOpen size={18} />} title={`Reefer door open ${c.doorOpenMin} min`}>Close the door unless loading or unloading.</Callout>}
      <Grid cols={4}>
        <Stat label="Now" value={c.last ? `${c.last.tempC}°C` : '—'} hint={c.last ? `${dateTime(c.last.at)} · ${String(c.last.source).toLowerCase()}` : 'waiting for first reading'} icon={<Thermometer size={16} />} tone={c.last && ((c.range.maxC !== null && c.last.tempC > c.range.maxC) || (c.range.minC !== null && c.last.tempC < c.range.minC)) ? 'bad' : 'brand'} />
        <Stat label="Time in range" value={c.timeInRangePct === null ? '—' : `${c.timeInRangePct}%`} hint={`range ${c.range.minC ?? '—'} to ${c.range.maxC ?? '—'}°C`} icon={<Snowflake size={16} />} tone={c.timeInRangePct === null ? 'neutral' : c.timeInRangePct >= 98 ? 'good' : c.timeInRangePct >= 90 ? 'warn' : 'bad'} />
        <Stat label="Mean kinetic temp" value={c.mktC === null ? '—' : `${c.mktC}°C`} hint={c.avgC === null ? undefined : `avg ${c.avgC}°C · min ${c.minC} · max ${c.maxC}`} />
        <Stat label="Verdict" value={<Badge tone={v.tone}>{v.label}</Badge>} hint={`${c.readings} readings · ${c.graceMin} min tolerance`} />
      </Grid>
      <Card title="Reefer temperature" subtitle="Shaded band is the agreed range; red dots are readings outside it." action={<div className="flex gap-2">{canLog && <Button size="sm" variant="secondary" icon={<Thermometer size={14} />} onClick={() => setLog(true)}>Log reading</Button>}{c.readings > 0 && <a href={`/api/v1/trips/${tripId}/cold-chain/certificate`} target="_blank" rel="noreferrer"><Button size="sm" variant="secondary" icon={<FileText size={14} />}>Certificate</Button></a>}</div>}>
        <TempChart series={c.series} minC={c.range.minC} maxC={c.range.maxC} />
      </Card>
      {c.excursions.length > 0 && (
        <Card title={`Excursions (${c.excursions.length})`} padded={false}>
          <Table rows={c.excursions as Any[]} columns={[
            { key: 'f', header: 'From', render: (e) => dateTime(e.start) },
            { key: 'm', header: 'Minutes', align: 'right', render: (e) => e.minutes },
            { key: 'k', header: 'Type', render: (e) => (e.kind === 'HIGH' ? 'Too warm' : 'Too cold') },
            { key: 'p', header: 'Peak', align: 'right', render: (e) => `${e.peakC}°C` },
            { key: 'b', header: 'Status', render: (e) => (e.breach ? <Badge tone="bad">Beyond tolerance</Badge> : <Badge tone="warn">Within tolerance</Badge>) },
          ]} />
        </Card>
      )}
      {log && <LogReading tripId={tripId} onClose={() => setLog(false)} />}
    </div>
  );
}

function LogReading({ tripId, onClose }: { tripId: string; onClose: () => void }) {
  const [temp, setTemp] = useState('');
  const [door, setDoor] = useState(false);
  const go = useAction(() => api.post(`/api/v1/trips/${tripId}/temperature`, { source: 'SENSOR', readings: [{ recordedAt: new Date().toISOString(), tempC: Number(temp), doorOpen: door }] }), { success: 'Reading saved', invalidate: [['cold-chain', tripId], ['trip', tripId]], onSuccess: onClose });
  return (
    <Modal open onClose={onClose} title="Log a temperature reading" footer={<Button loading={go.isPending} disabled={temp.trim() === '' || Number.isNaN(Number(temp))} onClick={() => go.mutate(undefined)}>Save reading</Button>}>
      <div className="space-y-3">
        <Field label="Reefer display (°C)"><Input inputMode="decimal" value={temp} onChange={(e) => setTemp(e.target.value.replace(/[^0-9.-]/g, ''))} placeholder="4.5" autoFocus /></Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={door} onChange={(e) => setDoor(e.target.checked)} /> Door is open (loading or unloading)</label>
      </div>
    </Modal>
  );
}
