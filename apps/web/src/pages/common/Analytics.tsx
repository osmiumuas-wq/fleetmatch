import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Clock, Leaf, ShieldCheck, Timer, Truck } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction } from '../../lib/hooks';
import { km, money, pct } from '../../lib/format';
import { Badge, Button, Card, Empty, Field, Grid, Loading, Page, Select, Stat, Table } from '../../components/ui';
import { BarChart } from '../../components/charts';

type Any = Record<string, any>;
const ratio = (a: number, b: number) => (b ? (a / b) * 100 : null);

export default function Analytics() {
  const { me } = useAuth();
  const sla = useQuery({ queryKey: ['sla'], queryFn: () => api.get<Any>('/api/v1/intel/sla') });
  const carbon = useQuery({ queryKey: ['carbon'], queryFn: () => api.get<Any>('/api/v1/intel/carbon') });
  if (sla.isLoading || carbon.isLoading) return <Loading />;
  const o = sla.data?.overall ?? {};
  const c = carbon.data!;
  const shipper = me?.org.type === 'SHIPPER';
  return (
    <Page title={shipper ? 'Analytics & carbon' : 'Analytics'} subtitle="Service levels for the last 90 days and emissions calculated to ISO 14083 / GLEC. Penalty-exempt halts (police, no-entry, weather, rest) do not count against on-time.">
      <Grid cols={5}>
        <Stat label="Delivered (90 d)" value={o.delivered ?? 0} icon={<Truck size={16} />} />
        <Stat label="On-time pickup" value={pct(ratio(o.pickup_on_time, o.pickup_measured))} icon={<Clock size={16} />} tone="brand" />
        <Stat label="On-time delivery" value={pct(ratio(o.delivery_on_time, o.delivery_measured))} icon={<Timer size={16} />} tone="good" />
        <Stat label="Tripartite proof (E4/E5)" value={pct(ratio(o.pod_e5, o.delivered))} icon={<ShieldCheck size={16} />} />
        <Stat label="CO₂e intensity" value={c.totals.intensityGPerTkm ? `${c.totals.intensityGPerTkm} g/tkm` : '—'} hint={`${(c.totals.wtwKg / 1000).toFixed(1)} t well-to-wheel`} icon={<Leaf size={16} />} tone="good" />
      </Grid>
      <div className="mt-4 grid gap-4 xl:grid-cols-2">
        <Card title="Emissions by month (kg CO₂e, well-to-wheel)">
          {c.monthly.length ? <BarChart ariaLabel="Monthly emissions" format={(v) => `${Math.round(v).toLocaleString('en-IN')} kg`} data={(c.monthly as Any[]).map((m) => ({ label: m.month, value: m.wtw, sub: `${m.trips} trips · ${m.intensity ?? '—'} g/tkm` }))} /> : <Empty title="No deliveries yet" />}
        </Card>
        <Card title="Emissions by vehicle class" padded={false}>
          <Table rows={c.byVehicleClass} dense empty={<Empty title="No data" />} columns={[
            { key: 'l', header: 'Class', render: (r: Any) => r.label },
            { key: 't', header: 'Trips', align: 'right', render: (r: Any) => r.trips },
            { key: 'w', header: 'kg CO₂e', align: 'right', render: (r: Any) => r.wtw.toLocaleString('en-IN') },
            { key: 'i', header: 'g/tkm', align: 'right', render: (r: Any) => r.intensity ?? '—' },
          ]} />
          <p className="border-t border-line px-4 py-3 text-xs text-ink-3">{c.method}</p>
        </Card>
        {shipper && (
          <Card title="Carrier scorecard (90 d)" padded={false}>
            <Table rows={sla.data?.byCarrier ?? []} dense empty={<Empty title="No deliveries yet" />} columns={[
              { key: 'c', header: 'Carrier', render: (r: Any) => r.carrier },
              { key: 't', header: 'Trips', align: 'right', render: (r: Any) => r.trips },
              { key: 'o', header: 'On time', align: 'right', render: (r: Any) => <Badge tone={r.on_time_pct === null ? 'neutral' : r.on_time_pct >= 90 ? 'good' : r.on_time_pct >= 75 ? 'warn' : 'bad'}>{pct(r.on_time_pct)}</Badge> },
              { key: 'r', header: 'Rating', align: 'right', render: (r: Any) => (r.rating_avg ? `${Number(r.rating_avg).toFixed(1)}★` : '—') },
              { key: 's', header: 'Trust', align: 'right', render: (r: Any) => r.trust_score },
            ]} />
          </Card>
        )}
        <Card title="Lanes (90 d)" padded={false}>
          <Table rows={sla.data?.byLane ?? []} dense empty={<Empty title="No deliveries yet" />} columns={[
            { key: 'l', header: 'Lane', render: (r: Any) => r.lane },
            { key: 't', header: 'Trips', align: 'right', render: (r: Any) => r.trips },
            { key: 'k', header: 'Avg distance', align: 'right', render: (r: Any) => km(r.km) },
            { key: 'o', header: 'On time', align: 'right', render: (r: Any) => pct(r.on_time_pct) },
          ]} />
        </Card>
        <RateCheck />
      </div>
    </Page>
  );
}

function RateCheck() {
  const ref = useQuery({ queryKey: ['reference'], queryFn: () => api.get<Any>('/api/v1/reference'), staleTime: Infinity });
  const places = useQuery({ queryKey: ['places-all'], queryFn: () => api.get<Any[]>('/api/v1/places?limit=200'), staleTime: Infinity });
  const [f, setF] = useState({ originCode: '', destCode: '', vehicleClass: 'CONTAINER_32_MXL' });
  const est = useAction(() => api.post<Any>('/api/v1/intel/rates/estimate', f));
  const r = est.data;
  const sorted = [...(places.data ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <Card title="Market rate check" subtitle="What a lane costs right now, from the live rate index">
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="From"><Select value={f.originCode} onChange={(e) => setF({ ...f, originCode: e.target.value })}><option value="">Choose…</option>{sorted.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</Select></Field>
        <Field label="To"><Select value={f.destCode} onChange={(e) => setF({ ...f, destCode: e.target.value })}><option value="">Choose…</option>{sorted.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</Select></Field>
        <Field label="Vehicle"><Select value={f.vehicleClass} onChange={(e) => setF({ ...f, vehicleClass: e.target.value })}>{(ref.data?.vehicleClasses ?? []).map((v: Any) => <option key={v.code} value={v.code}>{v.label}</option>)}</Select></Field>
      </div>
      <Button className="mt-3" onClick={() => est.mutate(undefined)} disabled={!f.originCode || !f.destCode || f.originCode === f.destCode} loading={est.isPending}>Check rate</Button>
      {r && (
        <div className="mt-4 rounded-xl bg-slate-50 p-4">
          <div className="text-xs text-ink-3">{r.perspective === 'CARRIER_PAYOUT' ? 'Carrier payout range' : 'All-in price range'} · {km(r.distanceKm)} · {r.samples} samples ({r.source.toLowerCase().replace(/_/g, ' ')})</div>
          <div className="mt-1 flex items-baseline gap-3 tabular"><span className="text-sm text-ink-3">{money(r.lowMinor)}</span><span className="text-2xl font-semibold">{money(r.medianMinor)}</span><span className="text-sm text-ink-3">{money(r.highMinor)}</span></div>
          {r.carbon && <div className="mt-1 text-xs text-ink-3">≈ {Math.round(r.carbon.wtwKg).toLocaleString('en-IN')} kg CO₂e well-to-wheel</div>}
        </div>
      )}
    </Card>
  );
}
