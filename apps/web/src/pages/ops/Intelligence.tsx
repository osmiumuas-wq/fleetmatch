import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Cpu, Play, RefreshCw } from 'lucide-react';
import { api } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { dateTime, money, titleCase } from '../../lib/format';
import { Badge, Button, Card, Empty, Field, Grid, Input, Loading, Page, Select, Stat, StatePill, Table, Tabs } from '../../components/ui';
import { BarChart, HBars, LineChart } from '../../components/charts';

type Any = Record<string, any>;

export default function Intelligence() {
  const [tab, setTab] = useState('twin');
  const recompute = useAction(() => api.post<Any>('/api/v1/intel/recompute'), { success: (r: Any) => `Recomputed ${r.rateIndexRows} rate-index rows and ${r.forecastRows} forecast points`, invalidate: [['intel-rates'], ['forecast']] });
  return (
    <Page title="Intelligence & digital twin" subtitle="Lane rate index, demand and supply forecasts, platform BI, and a reproducible network simulator for what-if planning." actions={<Button variant="secondary" icon={<RefreshCw size={15} />} onClick={() => recompute.mutate(undefined)} loading={recompute.isPending}>Recompute models</Button>}>
      <Tabs value={tab} onChange={setTab} tabs={[{ value: 'twin', label: 'Digital twin' }, { value: 'bi', label: 'Business intelligence' }, { value: 'rates', label: 'Rate index' }, { value: 'forecast', label: 'Forecasts' }]} />
      {tab === 'twin' && <Twin />}
      {tab === 'bi' && <Bi />}
      {tab === 'rates' && <Rates />}
      {tab === 'forecast' && <Forecast />}
    </Page>
  );
}

const KPI_LABELS: Array<[string, string, (v: number) => string, 'up' | 'down']> = [
  ['fillRatePct', 'Fill rate', (v) => `${v}%`, 'up'],
  ['avgHoursToCover', 'Hours to cover', (v) => `${v} h`, 'down'],
  ['emptyKmPct', 'Empty running', (v) => `${v}%`, 'down'],
  ['fleetUtilisationPct', 'Fleet utilisation', (v) => `${v}%`, 'up'],
  ['gmvMinor', 'GMV', (v) => money(v, { compact: true }), 'up'],
  ['platformMarginMinor', 'Platform margin', (v) => money(v, { compact: true }), 'up'],
  ['co2eTonnes', 'CO₂e', (v) => `${v} t`, 'down'],
  ['expired', 'Loads expired', (v) => String(v), 'down'],
];

function Twin() {
  const [p, setP] = useState({ name: 'Festive peak', days: 14, demandMultiplier: 1.4, fleetMultiplier: 1, priceChangePct: 5, backhaulMatching: true, registryOutagePct: 0, seed: 42 });
  const hist = useQuery({ queryKey: ['twin-history'], queryFn: () => api.get<Any[]>('/api/v1/intel/twin/history') });
  const run = useAction(() => api.post<Any>('/api/v1/intel/twin', { ...p, compareBaseline: true }), { invalidate: [['twin-history']] });
  const res = run.data;
  const num = (k: keyof typeof p) => (e: React.ChangeEvent<HTMLInputElement>) => setP({ ...p, [k]: Number(e.target.value) });
  return (
    <div className="grid gap-4 xl:grid-cols-3">
      <Card title="Scenario" subtitle="Seeded and deterministic: the same inputs always give the same result.">
        <div className="space-y-3">
          <Field label="Name"><Input value={p.name} onChange={(e) => setP({ ...p, name: e.target.value })} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Days"><Input type="number" min={1} max={60} value={p.days} onChange={num('days')} /></Field>
            <Field label="Seed"><Input type="number" value={p.seed} onChange={num('seed')} /></Field>
            <Field label={`Demand × ${p.demandMultiplier}`}><input className="w-full" type="range" min={0.5} max={3} step={0.1} value={p.demandMultiplier} onChange={num('demandMultiplier')} /></Field>
            <Field label={`Fleet × ${p.fleetMultiplier}`}><input className="w-full" type="range" min={0.5} max={3} step={0.1} value={p.fleetMultiplier} onChange={num('fleetMultiplier')} /></Field>
            <Field label={`Price change ${p.priceChangePct > 0 ? '+' : ''}${p.priceChangePct}%`}><input className="w-full" type="range" min={-30} max={30} step={1} value={p.priceChangePct} onChange={num('priceChangePct')} /></Field>
            <Field label={`Registry outage ${p.registryOutagePct}%`}><input className="w-full" type="range" min={0} max={100} step={5} value={p.registryOutagePct} onChange={num('registryOutagePct')} /></Field>
          </div>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={p.backhaulMatching} onChange={(e) => setP({ ...p, backhaulMatching: e.target.checked })} /> Backhaul matching on</label>
          <Button className="w-full" icon={<Play size={15} />} onClick={() => run.mutate(undefined)} loading={run.isPending}>Run simulation</Button>
        </div>
      </Card>
      <div className="space-y-4 xl:col-span-2">
        {!res ? (
          <Card><Empty icon={<Cpu />} title="Run a scenario" body="The twin replays today's network — trucks by region and lane demand from the last 60 days — under your assumptions, and compares it with a baseline." /></Card>
        ) : (
          <>
            <Card title={`Result vs baseline · ${res.scenario.kpis.shipmentsGenerated} loads generated`} padded={false}>
              <Table rows={KPI_LABELS} rowKey={(r) => r[0]} columns={[
                { key: 'k', header: 'Metric', render: (r) => r[1] },
                { key: 'b', header: 'Baseline', align: 'right', render: (r) => (res.baseline ? r[2](res.baseline.kpis[r[0]]) : '—') },
                { key: 's', header: 'Scenario', align: 'right', render: (r) => <span className="font-medium">{r[2](res.scenario.kpis[r[0]])}</span> },
                {
                  key: 'd', header: 'Change', align: 'right', render: (r) => {
                    if (!res.baseline) return '—';
                    const a = Number(res.baseline.kpis[r[0]]);
                    const b = Number(res.scenario.kpis[r[0]]);
                    if (a === b) return <Badge>no change</Badge>;
                    const better = r[3] === 'up' ? b > a : b < a;
                    if (!a) return <Badge tone={better ? 'good' : 'bad'}>{b > 0 ? '+' : ''}{r[2](b)}</Badge>;
                    const pctChg = ((b - a) / Math.abs(a)) * 100;
                    return <Badge tone={better ? 'good' : 'bad'}>{pctChg > 0 ? '+' : ''}{pctChg.toFixed(1)}%</Badge>;
                  },
                },
              ]} />
            </Card>
            <Card title="Fill rate by regional lane (scenario)">
              <HBars max={100} format={(v) => `${v}%`} data={(res.scenario.lanes as Any[]).slice(0, 12).map((l) => ({ label: l.lane.replace('>', ' → ').toLowerCase(), value: l.fillRatePct, hint: `${l.fulfilled}/${l.generated} loads` }))} />
            </Card>
          </>
        )}
        <Card title="Recent simulations" padded={false}>
          <Table rows={hist.data ?? []} dense empty={<Empty title="No simulations yet" />} columns={[
            { key: 'n', header: 'Scenario', render: (h: Any) => h.name },
            { key: 'w', header: 'Run', render: (h: Any) => dateTime(h.created_at) },
            { key: 'f', header: 'Fill rate', align: 'right', render: (h: Any) => `${h.result?.scenario?.fillRatePct ?? '—'}%` },
            { key: 'e', header: 'Empty km', align: 'right', render: (h: Any) => `${h.result?.scenario?.emptyKmPct ?? '—'}%` },
            { key: 'm', header: 'Model', render: (h: Any) => <span className="font-mono text-xs">{h.model_version} · seed {h.seed}</span> },
          ]} />
        </Card>
      </div>
    </div>
  );
}

function Bi() {
  const q = useQuery({ queryKey: ['bi'], queryFn: () => api.get<Any>('/api/v1/intel/bi') });
  if (q.isLoading) return <Loading />;
  const d = q.data!;
  const f = d.fill;
  return (
    <div className="space-y-4">
      <Grid cols={4}>
        <Stat label="Tender fill rate" value={f.tenders ? `${Math.round((f.awarded / f.tenders) * 100)}%` : '—'} hint={`${f.awarded} of ${f.tenders} awarded`} />
        <Stat label="Avg time to cover" value={f.avg_minutes_to_cover ? `${Math.round(f.avg_minutes_to_cover)} min` : '—'} />
        <Stat label="Marketplace GMV" value={money(d.market.gmv, { compact: true })} hint={`${d.market.completed} completed orders`} />
        <Stat label="Marketplace commission" value={money(d.market.commission, { compact: true })} />
      </Grid>
      <Card title="Weekly freight GMV">
        <BarChart ariaLabel="Weekly freight GMV" format={(v) => money(v, { compact: true })} data={(d.gmv as Any[]).slice(-16).map((w) => ({ label: w.week.slice(5), value: Number(w.gmv), sub: `${w.trips} trips · fees ${money(w.fees, { compact: true })}` }))} />
      </Card>
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="Top lanes by GMV" padded={false}>
          <Table rows={d.lanes} dense columns={[{ key: 'l', header: 'Lane', render: (l: Any) => l.lane }, { key: 't', header: 'Trips', align: 'right', render: (l: Any) => l.trips }, { key: 'g', header: 'GMV', align: 'right', render: (l: Any) => money(l.gmv, { compact: true }) }, { key: 'r', header: 'Take rate', align: 'right', render: (l: Any) => `${l.take_rate_pct ?? '—'}%` }]} />
        </Card>
        <Card title="Network">
          <HBars data={(d.orgs as Any[]).map((o) => ({ label: titleCase(o.type), value: o.n, hint: `avg trust ${o.avg_trust}` }))} />
          <div className="mt-4 flex flex-wrap gap-1.5">{(d.states as Any[]).map((s) => <span key={s.state} className="flex items-center gap-1 text-xs"><StatePill state={s.state} /> {s.n}</span>)}</div>
        </Card>
      </div>
    </div>
  );
}

function Rates() {
  const [cls, setCls] = useState('');
  const q = useQuery({ queryKey: ['intel-rates', cls], queryFn: () => api.get<Any[]>(`/api/v1/intel/rates${cls ? `?vehicleClass=${cls}` : ''}`) });
  const classes = useMemo(() => [...new Set((q.data ?? []).map((r) => r.vehicle_class))], [q.data]);
  return (
    <Card title="Lane rate index (per km, carrier payout)" subtitle="p25 / median / p75 from settled trips plus an EWMA trend; demand ÷ supply above 1 means a tight lane." padded={false} action={<Select className="w-48" value={cls} onChange={(e) => setCls(e.target.value)}><option value="">All vehicle classes</option>{classes.map((c) => <option key={c} value={c}>{titleCase(c)}</option>)}</Select>}>
      {q.isLoading ? <Loading /> : (
        <Table rows={q.data ?? []} dense empty={<Empty title="No rate index yet" body="Run “Recompute models”." />} columns={[
          { key: 'l', header: 'Lane', render: (r: Any) => r.lane_key.replace('>', ' → ') },
          { key: 'c', header: 'Class', render: (r: Any) => titleCase(r.vehicle_class) },
          { key: 'n', header: 'Samples', align: 'right', render: (r: Any) => r.samples },
          { key: 'p25', header: 'p25', align: 'right', render: (r: Any) => money(r.p25_per_km_minor) },
          { key: 'm', header: 'Median', align: 'right', render: (r: Any) => <span className="font-medium">{money(r.median_per_km_minor)}</span> },
          { key: 'p75', header: 'p75', align: 'right', render: (r: Any) => money(r.p75_per_km_minor) },
          { key: 'e', header: 'EWMA', align: 'right', render: (r: Any) => money(r.ewma_per_km_minor) },
          { key: 'd', header: 'Demand ÷ supply', align: 'right', render: (r: Any) => (r.demand_supply_ratio === null ? '—' : <Badge tone={Number(r.demand_supply_ratio) > 1.2 ? 'warn' : 'neutral'}>{Number(r.demand_supply_ratio).toFixed(2)}</Badge>) },
          { key: 'a', header: 'As of', render: (r: Any) => dateTime(r.as_of) },
        ]} />
      )}
    </Card>
  );
}

function Forecast() {
  const q = useQuery({ queryKey: ['forecast'], queryFn: () => api.get<Any>('/api/v1/intel/forecast') });
  const lanes = useMemo(() => {
    const m = new Map<string, Any[]>();
    for (const r of (q.data?.demand ?? []) as Any[]) m.set(r.lane, [...(m.get(r.lane) ?? []), r]);
    return [...m.entries()].sort((a, b) => b[1].reduce((s, x) => s + Number(x.value), 0) - a[1].reduce((s, x) => s + Number(x.value), 0));
  }, [q.data]);
  const [lane, setLane] = useState('');
  if (q.isLoading) return <Loading />;
  const cur = lanes.find((l) => l[0] === lane) ?? lanes[0];
  return (
    <div className="space-y-4">
      <Card title="Demand forecast (loads per day, 80% band)" subtitle="Weekly-seasonal exponential smoothing per regional lane" action={lanes.length > 0 && <Select className="w-56" value={cur?.[0] ?? ''} onChange={(e) => setLane(e.target.value)}>{lanes.map(([l]) => <option key={l} value={l}>{l.replace('>', ' → ').toLowerCase()}</option>)}</Select>}>
        {cur ? <LineChart ariaLabel={`Demand forecast ${cur[0]}`} format={(v) => v.toFixed(1)} labels={cur[1].map((r) => String(r.day).slice(5, 10))} series={[{ name: 'Forecast', values: cur[1].map((r) => Number(r.value)), band: cur[1].map((r) => [Number(r.lower), Number(r.upper)] as [number, number]) }]} /> : <Empty title="No forecast yet" body="Run “Recompute models”." />}
      </Card>
      <Card title="Supply outlook (next 72 h)" padded={false}>
        <Table rows={q.data?.supply ?? []} columns={[{ key: 'r', header: 'Region', render: (r: Any) => titleCase(r.region) }, { key: 'i', header: 'Idle now', align: 'right', render: (r: Any) => r.idleNow }, { key: 'f', header: 'Freeing 24 h', align: 'right', render: (r: Any) => r.freeingIn24h }, { key: 'f3', header: 'Freeing 72 h', align: 'right', render: (r: Any) => r.freeingIn72h }, { key: 'o', header: 'Open loads', align: 'right', render: (r: Any) => r.openLoads }, { key: 'b', header: 'Balance', align: 'right', render: (r: Any) => <Badge tone={r.balance < 0 ? 'warn' : 'good'}>{r.balance > 0 ? '+' : ''}{r.balance}</Badge> }]} />
      </Card>
    </div>
  );
}
