import { Link, useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Package, Truck, Users, Wallet } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { dateTime, money } from '../../lib/format';
import { Badge, Button, Card, Empty, Grid, Loading, Page, Progress, Stat, StatePill, Table } from '../../components/ui';
import { MapView } from '../../components/map';

type Any = Record<string, any>;

export default function CarrierHome() {
  const { me } = useAuth();
  const nav = useNavigate();
  const trips = useQuery({ queryKey: ['trips', 'active'], queryFn: () => api.get<Any[]>('/api/v1/trips?active=true&limit=100'), refetchInterval: 15_000 });
  const vehicles = useQuery({ queryKey: ['vehicles'], queryFn: () => api.get<Any[]>('/api/v1/fleet/vehicles?limit=200') });
  const board = useQuery({ queryKey: ['loadboard', 'home'], queryFn: () => api.get<{ items: Any[] }>('/api/v1/loadboard?limit=6') });
  const fin = useQuery({ queryKey: ['finance-summary'], queryFn: () => api.get<Any>('/api/v1/finance/summary') });
  if (trips.isLoading || vehicles.isLoading) return <Loading />;
  const active = trips.data ?? [];
  const v = vehicles.data ?? [];
  const idle = v.filter((x) => x.availability === 'AVAILABLE');
  const blocked = v.filter((x) => x.compliance?.status === 'BLOCKED' || x.compliance?.status === 'EXPIRING');
  const attention = active.filter((t) => t.open_exceptions > 0 || ['COMPLIANCE_HOLD'].includes(t.state) || (t.ewb_status !== 'NOT_REQUIRED' && t.ewb_status !== 'ACTIVE' && ['AT_PICKUP_LOADING', 'DISPATCH_CLEARED'].includes(t.state)));
  return (
    <Page title={me?.org.name ?? 'Fleet'} subtitle="Fleet utilisation, live trips and money in one view" actions={<Button icon={<Package size={16} />} onClick={() => nav('/app/carrier/loads')}>Find loads</Button>}>
      <Grid cols={4}>
        <Stat label="Trucks on trips" value={`${active.length}/${v.length}`} hint={`${idle.length} free right now`} icon={<Truck size={16} />} tone="brand" />
        <Stat label="Needs attention" value={attention.length} hint="Holds, exceptions, Red Legal Hold" icon={<AlertTriangle size={16} />} tone={attention.length ? 'warn' : 'good'} />
        <Stat label="Paid this month" value={money(fin.data?.payouts?.paid_month, { compact: true })} hint={`${money(fin.data?.payouts?.in_flight, { compact: true })} in flight`} icon={<Wallet size={16} />} tone="good" />
        <Stat label="Payout holds" value={money(fin.data?.payouts?.on_hold, { compact: true })} hint={(fin.data?.holds ?? []).map((h: Any) => h.hold_reason.toLowerCase().replace(/_/g, ' ')).join(', ') || 'None'} icon={<Users size={16} />} tone={fin.data?.payouts?.on_hold_count ? 'warn' : 'neutral'} />
      </Grid>
      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <Card title="Fleet map" className="xl:col-span-2" padded={false} action={<Link to="/app/carrier/dispatch" className="text-sm font-medium text-brand hover:underline">Dispatcher workbench</Link>}>
          <div className="p-4">
            <MapView height={330} markers={[...active.filter((t) => t.last_lat).map((t) => ({ id: t.id, lat: t.last_lat, lon: t.last_lon, kind: 'truck' as const, label: `${t.registration_no} · ${t.ref}`, color: t.risk_level === 'HIGH' ? '#d03b3b' : '#0369a1', onClick: () => nav(`/app/carrier/trips/${t.id}`) })), ...idle.filter((x) => x.lat).map((x) => ({ id: x.id, lat: x.lat, lon: x.lon, kind: 'pin' as const, label: `${x.registration_no} · idle`, color: '#1baf7a' }))]} />
          </div>
        </Card>
        <Card title="Best-matched loads" padded={false} action={<Link to="/app/carrier/loads" className="text-sm font-medium text-brand hover:underline">All loads</Link>}>
          <ul className="divide-y divide-line">
            {(board.data?.items ?? []).slice(0, 6).map((t) => (
              <li key={t.id} className="cursor-pointer px-4 py-3 hover:bg-slate-50" onClick={() => nav('/app/carrier/loads')}>
                <div className="flex justify-between gap-2"><span className="text-sm font-medium">{t.load.origin.name} → {t.load.destination.name}</span><span className="text-sm font-semibold tabular">{money(t.offer.payoutMinor)}</span></div>
                <div className="mt-0.5 flex items-center gap-2 text-xs text-ink-3">{t.vehicleLabel} · {dateTime(t.pickupFrom)} {t.match.backhaul && <Badge tone="good">backhaul</Badge>}</div>
              </li>
            ))}
            {!board.data?.items.length && <li><Empty title="No open loads" /></li>}
          </ul>
        </Card>
      </div>
      <Card title="Active trips" className="mt-4" padded={false}>
        <Table rows={active} onRowClick={(t) => nav(`/app/carrier/trips/${t.id}`)} empty={<Empty icon={<Truck />} title="No active trips" body="Accept a load to get started." />} columns={[
          { key: 'r', header: 'Trip', render: (t) => <div><div className="font-medium">{t.ref}</div><div className="text-xs text-ink-3">{t.registration_no}</div></div> },
          { key: 'l', header: 'Lane', render: (t) => `${t.origin_name} → ${t.dest_name}` },
          { key: 's', header: 'Status', render: (t) => <StatePill state={t.state} /> },
          { key: 'c', header: 'Compliance', render: (t) => <div className="flex gap-1"><StatePill state={t.clearance_status} />{t.ewb_status !== 'NOT_REQUIRED' && <StatePill state={t.ewb_status} label={`EWB ${t.ewb_status.toLowerCase().replace(/_/g, ' ')}`} />}</div> },
          { key: 'p', header: 'Progress', render: (t) => <div className="w-28"><Progress value={Number(t.progress_pct)} /></div> },
          { key: 'x', header: 'Alerts', render: (t) => (t.open_exceptions ? <Badge tone="warn">{t.open_exceptions}</Badge> : '—') },
        ]} />
      </Card>
      {blocked.length > 0 && (
        <Card title="Document health" className="mt-4" padded={false}>
          <Table rows={blocked} dense onRowClick={() => nav('/app/carrier/fleet')} columns={[{ key: 'r', header: 'Vehicle', render: (x) => x.registration_no }, { key: 's', header: 'Status', render: (x) => <StatePill state={x.compliance.status === 'BLOCKED' ? 'BLOCKED' : 'COOLDOWN'} label={x.compliance.status.toLowerCase()} /> }, { key: 'd', header: 'Documents', render: (x) => [...x.compliance.expired, ...x.compliance.missing, ...x.compliance.expiring].join(', ').replace(/VEHICLE_/g, '') }]} />
        </Card>
      )}
    </Page>
  );
}
