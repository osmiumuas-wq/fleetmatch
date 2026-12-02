import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Truck } from 'lucide-react';
import { api } from '../../lib/api';
import { useBase } from '../../lib/hooks';
import { dateTime, km } from '../../lib/format';
import { Badge, Card, Empty, Input, Loading, Page, Progress, StatePill, Table, Tabs } from '../../components/ui';
import { MapView } from '../../components/map';

type Any = Record<string, any>;

export default function Trips() {
  const nav = useNavigate();
  const base = useBase();
  const [tab, setTab] = useState('active');
  const [q, setQ] = useState('');
  const r = useQuery({ queryKey: ['trips', tab, q], queryFn: () => api.get<Any[]>(`/api/v1/trips?limit=200${tab === 'active' ? '&active=true' : tab !== 'all' ? `&status=${tab}` : ''}${q ? `&q=${encodeURIComponent(q)}` : ''}`), refetchInterval: 15_000 });
  const rows = r.data ?? [];
  return (
    <Page title="Trips" subtitle="Live execution with position, ETA, compliance and proof grade">
      <Tabs value={tab} onChange={setTab} tabs={[{ value: 'active', label: 'Active' }, { value: 'IN_TRANSIT', label: 'In transit' }, { value: 'UNLOADING_DOCK', label: 'At delivery' }, { value: 'DISPUTED_HOLD', label: 'Disputed' }, { value: 'SETTLED', label: 'Settled' }, { value: 'all', label: 'All' }]} />
      {tab === 'active' && rows.some((t) => t.last_lat) && <div className="mb-4"><MapView height={280} markers={rows.filter((t) => t.last_lat).map((t) => ({ id: t.id, lat: t.last_lat, lon: t.last_lon, kind: 'truck' as const, label: `${t.ref} · ${t.origin_name} → ${t.dest_name}`, color: t.risk_level === 'HIGH' ? '#d03b3b' : '#0369a1', onClick: () => nav(`${base}/trips/${t.id}`) }))} /></div>}
      <Card padded={false} title={`${rows.length} trips`} action={<Input placeholder="Search ref or city" value={q} onChange={(e) => setQ(e.target.value)} className="w-56" />}>
        {r.isLoading ? <Loading /> : (
          <Table rows={rows} onRowClick={(t) => nav(`${base}/trips/${t.id}`)} empty={<Empty icon={<Truck />} title="No trips here" />} columns={[
            { key: 'r', header: 'Trip', render: (t) => <div><div className="font-medium">{t.ref}</div><div className="text-xs text-ink-3">{t.registration_no}{t.execution_mode === 'B' ? ' · proxy' : ''}</div></div> },
            { key: 'l', header: 'Lane', render: (t) => <div>{t.origin_name} → {t.dest_name}<div className="text-xs text-ink-3">{km(t.distance_km)}</div></div> },
            { key: 's', header: 'Status', render: (t) => <StatePill state={t.state} /> },
            { key: 'p', header: 'Progress', render: (t) => <div className="w-28"><Progress value={Number(t.progress_pct)} /></div> },
            { key: 'e', header: 'ETA', render: (t) => <span className={t.eta_at && new Date(t.eta_at) > new Date(t.planned_delivery_at) ? 'text-amber-700' : ''}>{dateTime(t.eta_at ?? t.planned_delivery_at)}</span> },
            { key: 'x', header: 'Alerts', render: (t) => (t.open_exceptions ? <Badge tone={t.risk_level === 'HIGH' ? 'bad' : 'warn'}>{t.open_exceptions}</Badge> : '—') },
          ]} />
        )}
      </Card>
    </Page>
  );
}
