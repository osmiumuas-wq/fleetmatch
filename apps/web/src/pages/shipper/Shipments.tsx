import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Package, Plus } from 'lucide-react';
import { api } from '../../lib/api';
import { dateTime, kg, km, money, titleCase } from '../../lib/format';
import { Button, Card, Empty, ErrorState, Input, Loading, Page, StatePill, Table, Tabs } from '../../components/ui';

type Any = Record<string, any>;

export default function Shipments() {
  const nav = useNavigate();
  const [status, setStatus] = useState('');
  const [q, setQ] = useState('');
  const r = useQuery({ queryKey: ['shipments', status, q], queryFn: () => api.get<{ items: Any[]; counts: Array<{ status: string; n: number }> }>(`/api/v1/shipments?limit=200${status ? `&status=${status}` : ''}${q ? `&q=${encodeURIComponent(q)}` : ''}`) });
  const counts = Object.fromEntries((r.data?.counts ?? []).map((c) => [c.status, c.n]));
  return (
    <Page title="Shipments" subtitle="Every booking with its tender, trip and proof" actions={<Button icon={<Plus size={16} />} onClick={() => nav('/app/shipper/new')}>Book a truck</Button>}>
      <Tabs value={status} onChange={setStatus} tabs={[{ value: '', label: 'All' }, ...['TENDERING', 'ASSIGNED', 'IN_TRANSIT', 'DELIVERED', 'COMPLETED', 'CANCELLED', 'EXPIRED'].map((s) => ({ value: s, label: titleCase(s), count: counts[s] ?? 0 }))]} />
      <Card padded={false} action={<Input placeholder="Search ref or city" value={q} onChange={(e) => setQ(e.target.value)} className="w-56" />} title="Bookings">
        {r.isLoading ? <Loading /> : r.error ? <ErrorState error={r.error} /> : (
          <Table
            rows={r.data!.items}
            onRowClick={(row) => nav(`/app/shipper/shipments/${row.id}`)}
            empty={<Empty icon={<Package />} title="No shipments match" />}
            columns={[
              { key: 'ref', header: 'Shipment', render: (s) => <div><div className="font-medium">{s.ref}</div><div className="text-xs text-ink-3">{s.kind !== 'FTL' ? titleCase(s.kind) : s.commodity ?? titleCase(s.cargo_type)}</div></div> },
              { key: 'lane', header: 'Lane', render: (s) => <div><div>{s.origin_name} → {s.dest_name}</div><div className="text-xs text-ink-3">{km(s.distance_km)}</div></div> },
              { key: 'pickup', header: 'Pickup', render: (s) => dateTime(s.pickup_from) },
              { key: 'veh', header: 'Vehicle', render: (s) => <div className="text-xs">{titleCase(s.vehicle_class)}<div className="text-ink-3">{kg(s.weight_kg)}</div></div> },
              { key: 'status', header: 'Status', render: (s) => <StatePill state={s.trip_state ?? s.status} /> },
              { key: 'price', header: 'Total', align: 'right', render: (s) => money(s.total_minor) },
            ]}
          />
        )}
      </Card>
    </Page>
  );
}
