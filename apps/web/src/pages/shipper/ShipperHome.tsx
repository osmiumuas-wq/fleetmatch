import { Link, useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Leaf, Package, Plus, Receipt, Timer, Truck } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { dateTime, km, money, pct } from '../../lib/format';
import { Button, Card, Empty, Grid, Loading, Page, Progress, Stat, StatePill, Table } from '../../components/ui';
import { MapView } from '../../components/map';
import { BarChart } from '../../components/charts';

type Any = Record<string, any>;

export default function ShipperHome() {
  const { me } = useAuth();
  const nav = useNavigate();
  const ships = useQuery({ queryKey: ['shipments', 'home'], queryFn: () => api.get<{ items: Any[]; counts: Any[] }>('/api/v1/shipments?limit=200'), refetchInterval: 20_000 });
  const sla = useQuery({ queryKey: ['sla'], queryFn: () => api.get<Any>('/api/v1/intel/sla') });
  const carbon = useQuery({ queryKey: ['carbon'], queryFn: () => api.get<Any>('/api/v1/intel/carbon') });
  const fin = useQuery({ queryKey: ['finance-summary'], queryFn: () => api.get<Any>('/api/v1/finance/summary') });
  if (ships.isLoading) return <Loading />;
  const items = ships.data?.items ?? [];
  const active = items.filter((s) => s.trip_state && ['AWARDED_PENDING_COMPLIANCE', 'COMPLIANCE_HOLD', 'DISPATCH_CLEARED', 'EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING', 'IN_TRANSIT', 'UNLOADING_DOCK'].includes(s.trip_state));
  const tendering = items.filter((s) => s.status === 'TENDERING');
  const atRisk = active.filter((s) => s.risk_level !== 'LOW' || s.open_exceptions > 0);
  const o = sla.data?.overall;
  const onTime = o?.delivery_measured ? (o.delivery_on_time / o.delivery_measured) * 100 : null;
  const monthly = (carbon.data?.monthly ?? []).slice(-6);
  return (
    <Page title={`Good to see you, ${me?.user.name.split(' ')[0]}`} subtitle={`${me?.org.name} · freight control centre`} actions={<Button icon={<Plus size={16} />} onClick={() => nav('/app/shipper/new')}>Book a truck</Button>}>
      <Grid cols={4}>
        <Stat label="In motion" value={active.length} hint={`${tendering.length} awaiting a carrier`} icon={<Truck size={16} />} tone="brand" />
        <Stat label="Needs attention" value={atRisk.length} hint="Exceptions, holds or delay risk" icon={<AlertTriangle size={16} />} tone={atRisk.length ? 'warn' : 'good'} />
        <Stat label="On-time delivery (90d)" value={pct(onTime, 1)} hint={`${o?.delivery_measured ?? 0} delivered trips · halts for police/weather excluded`} icon={<Timer size={16} />} tone={onTime !== null && onTime >= 90 ? 'good' : 'warn'} />
        <Stat label="Freight spend this month" value={money(fin.data?.invoices?.freight_spend_month, { compact: true })} hint={`${fin.data?.invoices?.payable_count ?? 0} invoices open`} icon={<Receipt size={16} />} />
      </Grid>
      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <Card title="Live shipments" className="xl:col-span-2" padded={false} action={<Link to="/app/shipper/trips" className="text-sm font-medium text-brand hover:underline">Open control view</Link>}>
          <div className="p-4"><MapView height={300} markers={active.filter((s) => s.last_lat).map((s) => ({ id: s.trip_id, lat: s.last_lat ?? 0, lon: s.last_lon ?? 0, kind: 'truck' as const, label: `${s.trip_ref} · ${s.origin_name} → ${s.dest_name}`, color: s.risk_level === 'HIGH' ? '#d03b3b' : '#0369a1', onClick: () => nav(`/app/shipper/trips/${s.trip_id}`) }))} /></div>
          <Table
            rows={active.slice(0, 8)}
            onRowClick={(r) => nav(`/app/shipper/trips/${r.trip_id}`)}
            empty={<Empty icon={<Package />} title="Nothing moving right now" body="Book a truck to see it here with live position, ETA and proof." />}
            columns={[
              { key: 'ref', header: 'Trip', render: (r) => <span className="font-medium">{r.trip_ref}</span> },
              { key: 'lane', header: 'Lane', render: (r) => `${r.origin_name} → ${r.dest_name}` },
              { key: 'state', header: 'Status', render: (r) => <StatePill state={r.trip_state} /> },
              { key: 'progress', header: 'Progress', render: (r) => <div className="w-28"><Progress value={Number(r.progress_pct ?? 0)} /></div> },
              { key: 'eta', header: 'ETA', render: (r) => dateTime(r.eta_at) },
            ]}
          />
        </Card>
        <div className="space-y-4">
          <Card title="Awaiting a carrier" padded={false}>
            <Table rows={tendering.slice(0, 6)} onRowClick={(r) => nav(`/app/shipper/shipments/${r.id}`)} empty={<Empty title="No open tenders" />} dense columns={[{ key: 'lane', header: 'Lane', render: (r) => <span className="text-sm">{r.origin_name} → {r.dest_name}</span> }, { key: 'p', header: 'Pickup', render: (r) => <span className="text-xs">{dateTime(r.pickup_from)}</span> }]} />
          </Card>
          <Card title={<span className="inline-flex items-center gap-1.5"><Leaf size={15} className="text-good" /> Emissions by month</span>} subtitle={`Well-to-wheel, ISO 14083 · ${carbon.data?.totals?.intensityGPerTkm ?? '—'} g CO₂e per t·km overall`}>
            <BarChart ariaLabel="Monthly CO2e emissions" data={monthly.map((m: Any) => ({ label: m.month.slice(5), value: Math.round(m.wtw / 1000), sub: `${m.trips} trips` }))} format={(v) => `${Math.round(v)} t`} height={170} />
          </Card>
        </div>
      </div>
      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <Card title="Top lanes (90 days)" padded={false}>
          <Table rows={sla.data?.byLane ?? []} dense columns={[{ key: 'l', header: 'Lane', render: (r: Any) => r.lane }, { key: 't', header: 'Trips', align: 'right', render: (r: Any) => r.trips }, { key: 'k', header: 'Avg distance', align: 'right', render: (r: Any) => km(r.km) }, { key: 'o', header: 'On time', align: 'right', render: (r: Any) => pct(r.on_time_pct, 0) }]} />
        </Card>
        <Card title="Carrier scorecards (90 days)" padded={false}>
          <Table rows={sla.data?.byCarrier ?? []} dense columns={[{ key: 'c', header: 'Carrier', render: (r: Any) => r.carrier }, { key: 't', header: 'Trips', align: 'right', render: (r: Any) => r.trips }, { key: 'o', header: 'On time', align: 'right', render: (r: Any) => pct(r.on_time_pct, 0) }, { key: 'r', header: 'Rating', align: 'right', render: (r: Any) => (r.rating_avg ? Number(r.rating_avg).toFixed(1) : '—') }, { key: 's', header: 'Trust', align: 'right', render: (r: Any) => r.trust_score }]} />
        </Card>
      </div>
    </Page>
  );
}
