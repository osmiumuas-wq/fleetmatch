import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { CheckCircle2, IndianRupee, Receipt, Star, Store } from 'lucide-react';
import { api } from '../../lib/api';
import { ago, dateTime, money, titleCase } from '../../lib/format';
import { Badge, Button, Card, Empty, Grid, Loading, Page, Stat, StatePill, Table } from '../../components/ui';

type Any = Record<string, any>;
const CLOSED = ['COMPLETED', 'CANCELLED', 'REJECTED', 'NO_SHOW'];

export default function PartnerHome() {
  const nav = useNavigate();
  const e = useQuery({ queryKey: ['partner-earnings'], queryFn: () => api.get<Any>('/api/v1/partner/earnings') });
  const o = useQuery({ queryKey: ['orders', 'partner'], queryFn: () => api.get<Any[]>('/api/v1/orders?side=partner'), refetchInterval: 15_000 });
  const l = useQuery({ queryKey: ['listings'], queryFn: () => api.get<Any[]>('/api/v1/partner/service-points') });
  if (e.isLoading || o.isLoading || l.isLoading) return <Loading />;
  const s = e.data?.stats ?? {};
  const open = (o.data ?? []).filter((x) => !CLOSED.includes(x.status));
  const points = l.data ?? [];
  return (
    <Page title="Partner overview" subtitle="Orders, bookings and dispatch requests from fleets and drivers across the network" actions={<Button onClick={() => nav('/app/partner/orders')}>Open order queue</Button>}>
      <Grid cols={4}>
        <Stat label="Open requests" value={open.length} icon={<Receipt size={16} />} tone={open.length ? 'brand' : 'neutral'} />
        <Stat label="Completed" value={s.completed ?? 0} hint={`of ${s.orders ?? 0} orders`} icon={<CheckCircle2 size={16} />} tone="good" />
        <Stat label="Net earnings" value={money(s.net_minor, { compact: true })} hint="After platform commission" icon={<IndianRupee size={16} />} />
        <Stat label="Customer rating" value={s.rating ? `${Number(s.rating).toFixed(2)}★` : '—'} icon={<Star size={16} />} />
      </Grid>
      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <Card title="Needs action" className="xl:col-span-2" padded={false}>
          <Table rows={open.slice(0, 10)} onRowClick={() => nav('/app/partner/orders')} empty={<Empty icon={<Receipt />} title="No open requests" body="New orders and bookings appear here and as notifications." />} columns={[
            { key: 'r', header: 'Order', render: (x) => <div><div className="font-medium">{x.ref}</div><div className="text-xs text-ink-3">{x.service_name}</div></div> },
            { key: 'i', header: 'Items', render: (x) => <span className="text-xs">{(x.lines ?? []).map((li: Any) => `${li.qty}× ${li.name}`).join(', ')}</span> },
            { key: 'w', header: 'When', render: (x) => (x.scheduled_for ? dateTime(x.scheduled_for) : ago(x.created_at)) },
            { key: 't', header: 'Total', align: 'right', render: (x) => money(x.total_minor) },
            { key: 's', header: 'Status', render: (x) => <StatePill state={x.status} /> },
          ]} />
        </Card>
        <Card title="Your listings" padded={false} action={<Button size="sm" variant="secondary" onClick={() => nav('/app/partner/listings')}>Manage</Button>}>
          {points.length ? (
            <ul className="divide-y divide-line">
              {points.map((p) => (
                <li key={p.id} className="flex items-center justify-between gap-2 px-4 py-2.5 text-sm">
                  <div className="min-w-0"><div className="truncate font-medium">{p.name}</div><div className="text-xs text-ink-3">{titleCase(p.category)} · {p.offerings.length} items</div></div>
                  <div className="flex shrink-0 items-center gap-1.5">{p.verified ? <Badge tone="good">verified</Badge> : <Badge tone="warn">unverified</Badge>}<StatePill state={p.status} /></div>
                </li>
              ))}
            </ul>
          ) : <Empty icon={<Store />} title="No listings yet" body="Add a listing so fleets and drivers can find you." />}
        </Card>
      </div>
    </Page>
  );
}
