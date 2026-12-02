import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Leaf, Repeat, Route } from 'lucide-react';
import { api } from '../../lib/api';
import { dateTime, km } from '../../lib/format';
import { Badge, Button, Card, Empty, Grid, Loading, Page, Stat, Table } from '../../components/ui';

type Any = Record<string, any>;

export default function Backhaul() {
  const nav = useNavigate();
  const q = useQuery({ queryKey: ['backhaul'], queryFn: () => api.get<Any[]>('/api/v1/intel/backhaul'), refetchInterval: 30_000 });
  const supply = useQuery({ queryKey: ['forecast'], queryFn: () => api.get<Any>('/api/v1/intel/forecast') });
  if (q.isLoading) return <Loading />;
  const rows = q.data ?? [];
  const saved = rows.reduce((s, r) => s + r.emptyKmSaved, 0);
  const co2 = rows.reduce((s, r) => s + r.co2SavedKg, 0);
  return (
    <Page title="Backhaul matching" subtitle="Return loads near where your trucks are about to finish — fewer empty kilometres, more money, less diesel.">
      <Grid cols={3}>
        <Stat label="Matches available" value={rows.length} icon={<Repeat size={16} />} tone="brand" />
        <Stat label="Empty km you could avoid" value={km(saved)} icon={<Route size={16} />} tone="good" />
        <Stat label="CO₂e avoided" value={`${co2.toLocaleString('en-IN')} kg`} icon={<Leaf size={16} />} tone="good" />
      </Grid>
      <Card title="Suggested return loads" className="mt-4" padded={false} action={<Button size="sm" variant="secondary" onClick={() => nav('/app/carrier/loads?sort=match')}>Open load board</Button>}>
        <Table rows={rows} empty={<Empty icon={<Repeat />} title="No backhaul matches right now" body="Matches appear when an open load starts within 75 km of where one of your active trips ends, after it frees up." />} columns={[
          { key: 't', header: 'Your truck', render: (r) => <div><div className="font-medium">{r.vehicle}</div><div className="text-xs text-ink-3">{r.tripRef} · free {dateTime(r.freeAt)} at {r.at}</div></div> },
          { key: 'l', header: 'Return load', render: (r) => <div><div>{r.tender.lane}</div><div className="text-xs text-ink-3">{km(r.tender.distanceKm)} · pickup {dateTime(r.tender.pickupFrom)}</div></div> },
          { key: 'g', header: 'Gap', align: 'right', render: (r) => km(r.gapKm) },
          { key: 's', header: 'Empty km saved', align: 'right', render: (r) => <Badge tone="good">{km(r.emptyKmSaved)}</Badge> },
          { key: 'c', header: 'CO₂e saved', align: 'right', render: (r) => `${r.co2SavedKg} kg` },
        ]} />
      </Card>
      <Card title="Where capacity is heading (72 h supply outlook)" className="mt-4" padded={false}>
        <Table rows={supply.data?.supply ?? []} columns={[{ key: 'r', header: 'Region', render: (r: Any) => r.region }, { key: 'i', header: 'Idle now', align: 'right', render: (r: Any) => r.idleNow }, { key: 'f', header: 'Freeing in 24h', align: 'right', render: (r: Any) => r.freeingIn24h }, { key: 'f3', header: 'Freeing in 72h', align: 'right', render: (r: Any) => r.freeingIn72h }, { key: 'o', header: 'Open loads', align: 'right', render: (r: Any) => r.openLoads }, { key: 'b', header: 'Balance', align: 'right', render: (r: Any) => <Badge tone={r.balance < 0 ? 'warn' : 'good'}>{r.balance > 0 ? '+' : ''}{r.balance}</Badge> }]} />
      </Card>
    </Page>
  );
}
