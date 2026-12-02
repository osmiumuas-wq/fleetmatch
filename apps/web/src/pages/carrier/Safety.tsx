import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BedDouble, Clock, Moon, ShieldAlert, Siren } from 'lucide-react';
import { api } from '../../lib/api';
import { dateTime, duration, money, titleCase } from '../../lib/format';
import { Badge, Callout, Card, Empty, Grid, Loading, Page, Progress, Stat, Table, Tabs } from '../../components/ui';

type Any = Record<string, any>;

const LEVEL_TONE: Record<string, 'good' | 'warn' | 'bad'> = { OK: 'good', REST_SOON: 'warn', REST_NOW: 'bad' };
const LEVEL_LABEL: Record<string, string> = { OK: 'Fit to drive', REST_SOON: 'Break due soon', REST_NOW: 'Must rest now' };
const OUTCOME_TONE: Record<string, 'good' | 'warn' | 'bad' | 'neutral'> = { CLEARED: 'good', FINE_WITH_RECEIPT: 'warn', GOODS_DETAINED: 'bad', VEHICLE_DETAINED: 'bad', UNOFFICIAL_DEMAND: 'bad' };

export default function Safety() {
  const [tab, setTab] = useState('fatigue');
  const fatigue = useQuery({ queryKey: ['fleet-fatigue'], queryFn: () => api.get<Any[]>('/api/v1/fleet/fatigue'), refetchInterval: 60_000 });
  const cps = useQuery({ queryKey: ['checkpoints'], queryFn: () => api.get<Any>('/api/v1/checkpoints') });
  const hot = useQuery({ queryKey: ['checkpoint-hotspots'], queryFn: () => api.get<Any[]>('/api/v1/checkpoints/hotspots'), enabled: tab === 'hotspots' });
  const guide = useQuery({ queryKey: ['gst-guide'], queryFn: () => api.get<{ steps: string[] }>('/api/v1/checkpoints/gst-guide'), staleTime: Infinity, enabled: tab === 'gst' });
  if (fatigue.isLoading || cps.isLoading) return <Loading />;
  const f = fatigue.data ?? [];
  const s = cps.data?.stats ?? {};
  const restNow = f.filter((d) => d.level === 'REST_NOW');
  const open = ((cps.data?.stops ?? []) as Any[]).filter((c) => !c.ended_at);
  return (
    <Page title="Driver safety & road stops" subtitle="Fatigue limits from the Motor Transport Workers Act (5 h continuous, 8 h a day, 48 h a week) checked against live GPS — and every police, RTO and GST stop your drivers report, with time lost and outcome.">
      {restNow.length > 0 && <div className="mb-3"><Callout tone="bad" icon={<BedDouble size={18} />} title={`${restNow.length} driver(s) must rest now`}>{restNow.map((d) => `${d.name} (${d.tripRef})`).join(', ')} — the driver app is already showing them the nearest verified parking and rest stops.</Callout></div>}
      {open.length > 0 && <div className="mb-3"><Callout tone="warn" icon={<Siren size={18} />} title={`${open.length} truck(s) stopped by officials right now`}>{open.map((c) => `${c.driver_name ?? 'driver'} · ${titleCase(c.kind)} since ${dateTime(c.started_at)}`).join('; ')}</Callout></div>}
      <Grid cols={4}>
        <Stat label="Drivers on the road" value={f.length} icon={<Clock size={16} />} />
        <Stat label="Need rest" value={f.filter((d) => d.level !== 'OK').length} icon={<Moon size={16} />} tone={restNow.length ? 'bad' : f.some((d) => d.level !== 'OK') ? 'warn' : 'good'} />
        <Stat label="Road stops (90 days)" value={s.stops ?? 0} hint={`${s.hours_lost ?? 0} h lost · ${s.gst ?? 0} GST`} icon={<ShieldAlert size={16} />} />
        <Stat label="Fines with receipt" value={money(s.fines_minor ?? 0, { compact: true })} hint={`${s.unofficial ?? 0} unofficial demand(s) reported`} icon={<Siren size={16} />} tone={s.unofficial ? 'warn' : 'neutral'} />
      </Grid>
      <div className="mt-4">
        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'fatigue', label: 'Fatigue board', count: f.length }, { value: 'scores', label: 'Driver scorecards' }, { value: 'stops', label: 'Road stops', count: (cps.data?.stops ?? []).length }, { value: 'hotspots', label: 'Hotspots' }, { value: 'gst', label: 'GST interception guide' }]} />
        {tab === 'fatigue' && (
          <Card padded={false} subtitle="Riskiest first. Score combines continuous driving, the last 24 h, night hours (00:00–05:00) and the week.">
            <Table rows={f} empty={<Empty icon={<BedDouble />} title="No drivers on active trips" />} columns={[
              { key: 'd', header: 'Driver', render: (d: Any) => <div><div className="font-medium">{d.name}</div><div className="text-xs text-ink-3">{d.tripRef}</div></div> },
              { key: 'l', header: 'Status', render: (d: Any) => <Badge tone={LEVEL_TONE[d.level]}>{LEVEL_LABEL[d.level]}</Badge> },
              { key: 's', header: 'Risk', render: (d: Any) => <div className="w-28"><Progress value={d.score} tone={d.score >= 75 ? 'warn' : d.score >= 50 ? 'warn' : 'good'} /><div className="mt-0.5 text-[11px] text-ink-3">{d.score}/100</div></div> },
              { key: 'c', header: 'Without a break', align: 'right', render: (d: Any) => (d.stats ? duration(d.stats.continuousMin) : '—') },
              { key: '24', header: 'Last 24 h', align: 'right', render: (d: Any) => (d.stats ? duration(d.stats.last24hMin) : '—') },
              { key: 'w', header: 'This week', align: 'right', render: (d: Any) => (d.stats ? duration(d.stats.last7dMin) : '—') },
              { key: 'r', header: 'Why', render: (d: Any) => <span className="text-xs text-ink-2">{d.reasons[0] ?? (d.level === 'OK' ? `Next break due in ${duration(d.breakDueInMin)}` : '')}</span> },
            ]} />
          </Card>
        )}
        {tab === 'stops' && (
          <Card padded={false} subtitle="Reported by drivers from the app. Stops of 30 min or more are logged as excused delays — no late-delivery penalty.">
            <Table rows={cps.data?.stops ?? []} empty={<Empty icon={<ShieldAlert />} title="No road stops reported" />} columns={[
              { key: 'w', header: 'When', render: (c: Any) => <div><div>{dateTime(c.started_at)}</div><div className="text-xs text-ink-3">{c.place ?? c.state ?? ''}</div></div> },
              { key: 'k', header: 'Who stopped', render: (c: Any) => titleCase(c.kind) },
              { key: 'd', header: 'Driver · trip', render: (c: Any) => <div className="text-xs"><div>{c.driver_name ?? '—'}</div><div className="text-ink-3">{c.trip_ref ?? 'no trip'}</div></div> },
              { key: 't', header: 'Time lost', align: 'right', render: (c: Any) => (c.ended_at ? duration(Math.round((new Date(c.ended_at).getTime() - new Date(c.started_at).getTime()) / 60000)) : <Badge tone="warn">ongoing</Badge>) },
              { key: 'o', header: 'Outcome', render: (c: Any) => (c.outcome ? <Badge tone={OUTCOME_TONE[c.outcome] ?? 'neutral'}>{titleCase(c.outcome)}</Badge> : '—') },
              { key: 'a', header: 'Paid', align: 'right', render: (c: Any) => (c.amount_minor ? <span>{money(c.amount_minor)}{c.receipt_ref && <span className="block text-[11px] text-ink-3">rcpt {c.receipt_ref}</span>}</span> : '—') },
              { key: 'm', header: 'GST forms', render: (c: Any) => <span className="text-xs">{Object.entries(c.mov_refs ?? {}).map(([k, v]) => `${k} ${v}`).join(', ') || '—'}</span> },
            ]} />
          </Card>
        )}
        {tab === 'hotspots' && (
          <Card padded={false} subtitle="Pooled across every FleetMatch fleet (90 days, at least 3 reports). Plan around the slow ones; report unofficial demands to the authority concerned.">
            {hot.isLoading ? <Loading /> : (
              <Table rows={hot.data ?? []} empty={<Empty title="Not enough reports yet" />} columns={[
                { key: 'p', header: 'Place', render: (h: Any) => <div><div className="font-medium">{h.place}</div><div className="text-xs text-ink-3">{h.state}</div></div> },
                { key: 'k', header: 'Checkpoint', render: (h: Any) => titleCase(h.kind) },
                { key: 'n', header: 'Reports', align: 'right', render: (h: Any) => h.stops },
                { key: 'a', header: 'Average stop', align: 'right', render: (h: Any) => duration(h.avg_min) },
                { key: 'd', header: 'Detained', align: 'right', render: (h: Any) => `${h.detained_pct}%` },
                { key: 'u', header: 'Unofficial demands', align: 'right', render: (h: Any) => <span className={h.unofficial_pct >= 30 ? 'font-medium text-critical' : ''}>{h.unofficial_pct}%</span> },
              ]} />
            )}
          </Card>
        )}
        {tab === 'scores' && <Scorecards />}
        {tab === 'gst' && (
          <Card title="If a GST mobile squad stops the truck" subtitle="Section 129 of the CGST Act and Circular 41/15/2018 — what drivers should expect and ask for.">
            <ol className="list-decimal space-y-2 pl-5 text-sm">{(guide.data?.steps ?? []).map((s) => <li key={s}>{s}</li>)}</ol>
            <p className="mt-4 text-xs text-ink-3">Drivers see this in the app the moment they report a GST stop. Valid e-way bill, invoice and LR are already in their Papers folder.</p>
          </Card>
        )}
      </div>
    </Page>
  );
}

const GRADE_TONE: Record<string, 'good' | 'brand' | 'warn' | 'bad'> = { A: 'good', B: 'brand', C: 'warn', D: 'bad' };
function Scorecards() {
  const [days, setDays] = useState(30);
  const q = useQuery({ queryKey: ['scorecards', days], queryFn: () => api.get<Any[]>(`/api/v1/fleet/scorecards?days=${days}`) });
  return (
    <Card padded={false} title="Driver scorecards" subtitle="Speeding over 80 km/h (goods-vehicle limit on highways), sudden stops, rest breaks, on-time delivery, clean PODs, daily truck checks and conduct. Use it to reward good drivers, not only to warn." action={<div className="flex gap-1">{[30, 90].map((d) => <button key={d} onClick={() => setDays(d)} className={`rounded-md px-2 py-1 text-xs ${days === d ? 'bg-ink text-white' : 'text-ink-3 hover:bg-slate-100'}`}>{d} days</button>)}</div>}>
      {q.isLoading ? <Loading /> : (
        <Table rows={q.data ?? []} empty={<Empty title="No driving recorded yet" />} columns={[
          { key: 'r', header: '#', render: (d) => <span className="tabular text-ink-3">{d.rank}</span> },
          { key: 'n', header: 'Driver', render: (d) => <span className="font-medium">{d.name}</span> },
          { key: 's', header: 'Score', render: (d) => <div className="flex w-36 items-center gap-2"><span className="w-7 font-semibold tabular">{d.score}</span><Progress value={d.score} tone={d.score >= 85 ? 'good' : d.score >= 70 ? 'brand' : d.score >= 55 ? 'warn' : 'bad'} /><Badge tone={GRADE_TONE[d.grade]}>{d.grade}</Badge></div> },
          { key: 'k', header: 'Km', align: 'right', render: (d) => d.input.kmDriven.toLocaleString('en-IN') },
          { key: 'o', header: 'Over-speed', align: 'right', render: (d) => d.input.overspeedEvents },
          { key: 'h', header: 'Sudden stops', align: 'right', render: (d) => d.input.hardStops },
          { key: 't', header: 'On time', align: 'right', render: (d) => (d.input.trips ? `${d.input.onTimeTrips}/${d.input.trips}` : '—') },
          { key: 'i', header: 'Truck checks', align: 'right', render: (d) => `${d.input.inspectionsDone}/${Math.max(1, d.input.inspectionDays)}` },
          { key: 'tip', header: 'Coaching', render: (d) => <span className="text-xs text-ink-2">{d.tips[0] ?? 'Keep it up'}</span> },
        ]} />
      )}
    </Card>
  );
}
