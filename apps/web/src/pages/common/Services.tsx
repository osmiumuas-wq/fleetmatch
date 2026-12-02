import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { BadgeCheck, Search, Star, Store } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction, useBase } from '../../lib/hooks';
import { ago, dateTime, money, titleCase } from '../../lib/format';
import { Badge, Button, Card, Empty, Input, Loading, Page, StatePill, Table, Tabs, cx } from '../../components/ui';
import { MapView } from '../../components/map';

type Any = Record<string, any>;

export function orderCode(id: string): string | null {
  try {
    return localStorage.getItem(`fm-order-code-${id}`);
  } catch {
    return null;
  }
}

export default function Services() {
  const { me, can } = useAuth();
  const [tab, setTab] = useState('find');
  const fleetOrg = me?.org.type === 'CARRIER' || me?.org.type === 'BROKER';
  const showPolicies = fleetOrg && (can('fleet:manage') || can('finance:manage'));
  return (
    <Page title="Services" subtitle="Universal search and booking across food, parking, rest stops, roadside help, fuel, workshops, weighbridges, warehousing, insurance and more — from verified partners.">
      <Tabs value={tab} onChange={setTab} tabs={[{ value: 'find', label: 'Find services' }, { value: 'orders', label: 'My orders & bookings' }, ...(showPolicies ? [{ value: 'policies', label: 'Driver spend controls' }] : [])]} />
      {tab === 'find' && <Find />}
      {tab === 'orders' && <MyOrders />}
      {tab === 'policies' && <Policies />}
    </Page>
  );
}

function Find() {
  const nav = useNavigate();
  const base = useBase();
  const [cat, setCat] = useState('');
  const [q, setQ] = useState('');
  const [verified, setVerified] = useState(false);
  const cats = useQuery({ queryKey: ['service-categories'], queryFn: () => api.get<Any[]>('/api/v1/services/categories'), staleTime: 300_000 });
  const res = useQuery({ queryKey: ['services', cat, q, verified], queryFn: () => api.get<Any[]>(`/api/v1/services?limit=60${cat ? `&category=${cat}` : ''}${q.length >= 2 ? `&q=${encodeURIComponent(q)}` : ''}${verified ? '&verifiedOnly=true' : ''}`) });
  const rows = res.data ?? [];
  return (
    <div className="space-y-4">
      <div className="scroll-thin -mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
        <button onClick={() => setCat('')} className={cx('whitespace-nowrap rounded-full border px-3 py-1.5 text-sm', !cat ? 'border-ink bg-ink text-white' : 'border-line bg-white hover:bg-slate-50')}>All</button>
        {(cats.data ?? []).filter((c) => c.listings > 0).map((c) => (
          <button key={c.code} onClick={() => setCat(c.code)} className={cx('whitespace-nowrap rounded-full border px-3 py-1.5 text-sm', cat === c.code ? 'border-ink bg-ink text-white' : 'border-line bg-white hover:bg-slate-50')}>{c.label} <span className="opacity-60">{c.listings}</span></button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative w-full max-w-sm"><Search size={16} className="absolute left-3 top-2.5 text-ink-3" aria-hidden /><Input className="pl-9" placeholder="Search by name or amenity (shower, veg, tyre…)" value={q} onChange={(e) => setQ(e.target.value)} /></div>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={verified} onChange={(e) => setVerified(e.target.checked)} /> Verified partners only</label>
      </div>
      {res.isLoading ? <Loading /> : !rows.length ? <Card><Empty icon={<Store />} title="No services match" /></Card> : (
        <div className="grid gap-4 xl:grid-cols-5">
          <div className="grid content-start gap-3 sm:grid-cols-2 xl:col-span-3">
            {rows.map((s) => (
              <button key={s.id} onClick={() => nav(`${base}/services/${s.id}`)} className="rounded-xl border border-line bg-panel p-4 text-left transition-shadow hover:shadow-md">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0"><div className="truncate font-medium">{s.name}</div><div className="text-xs text-ink-3">{titleCase(s.category)} · {s.partner_name}</div></div>
                  {s.verified && <BadgeCheck size={18} className="shrink-0 text-good" aria-label="Verified partner" />}
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1.5 text-xs">
                  {s.rating_count > 0 && <Badge icon={<Star size={11} />}>{Number(s.rating_avg).toFixed(1)} ({s.rating_count})</Badge>}
                  {s.open_24x7 ? <Badge tone="good">24×7</Badge> : s.open_hours && <Badge>{s.open_hours}</Badge>}
                  {s.capacity !== null && <Badge tone={s.available > 0 ? 'info' : 'warn'}>{s.available}/{s.capacity} free</Badge>}
                  {s.price_from_minor && <span className="text-ink-3">from {money(s.price_from_minor)}</span>}
                </div>
                {s.amenities?.length > 0 && <div className="mt-2 line-clamp-1 text-xs text-ink-3">{s.amenities.join(' · ')}</div>}
              </button>
            ))}
          </div>
          <div className="xl:col-span-2"><div className="sticky top-4"><MapView height={480} markers={rows.map((s) => ({ id: s.id, lat: s.lat, lon: s.lon, kind: 'service' as const, color: s.verified ? '#0ca30c' : '#64748b', label: s.name, onClick: () => nav(`${base}/services/${s.id}`) }))} /></div></div>
        </div>
      )}
    </div>
  );
}

function MyOrders() {
  const q = useQuery({ queryKey: ['orders', 'buyer'], queryFn: () => api.get<Any[]>('/api/v1/orders?side=buyer'), refetchInterval: 15_000 });
  const cancel = useAction((id: string) => api.post(`/api/v1/orders/${id}/status`, { status: 'CANCELLED' }), { success: 'Cancelled', invalidate: [['orders']] });
  const rate = useAction((a: { id: string; stars: number }) => api.post(`/api/v1/orders/${a.id}/rate`, { stars: a.stars }), { success: 'Thanks for rating', invalidate: [['orders']] });
  if (q.isLoading) return <Loading />;
  return (
    <Card padded={false}>
      <Table rows={q.data ?? []} empty={<Empty icon={<Store />} title="No orders yet" />} columns={[
        { key: 'r', header: 'Order', render: (o) => <div><div className="font-medium">{o.ref}</div><div className="text-xs text-ink-3">{o.service_name}</div></div> },
        { key: 'i', header: 'Items', render: (o) => <span className="text-xs">{(o.lines ?? []).map((l: Any) => `${l.qty}× ${l.name}`).join(', ')}</span> },
        { key: 'w', header: 'When', render: (o) => (o.scheduled_for ? dateTime(o.scheduled_for) : ago(o.created_at)) },
        { key: 't', header: 'Total', align: 'right', render: (o) => money(o.total_minor) },
        { key: 's', header: 'Status', render: (o) => <StatePill state={o.status} /> },
        { key: 'c', header: 'Completion code', render: (o) => (['COMPLETED', 'CANCELLED', 'REJECTED', 'NO_SHOW'].includes(o.status) ? '—' : <span className="font-mono text-base font-semibold tracking-widest">{orderCode(o.id) ?? '••••'}</span>) },
        {
          key: 'a', header: '', align: 'right', render: (o) => o.status === 'COMPLETED' ? (o.rating ? <Badge icon={<Star size={11} />}>{o.rating}</Badge> : <span className="inline-flex gap-0.5">{[1, 2, 3, 4, 5].map((n) => <button key={n} aria-label={`${n} stars`} onClick={() => rate.mutate({ id: o.id, stars: n })} className="text-amber-500 hover:scale-110"><Star size={15} /></button>)}</span>)
            : ['PLACED', 'REQUESTED'].includes(o.status) ? <Button size="sm" variant="ghost" onClick={() => cancel.mutate(o.id)}>Cancel</Button> : null,
        },
      ]} />
      <p className="border-t border-line px-4 py-3 text-xs text-ink-3">Share the completion code with the provider only after you have received the service. It is shown once when you order and kept on this device.</p>
    </Card>
  );
}

function Policies() {
  const q = useQuery({ queryKey: ['spend-policies'], queryFn: () => api.get<Any[]>('/api/v1/spend-policies') });
  const cats = useQuery({ queryKey: ['service-categories'], queryFn: () => api.get<Any[]>('/api/v1/services/categories'), staleTime: 300_000 });
  const save = useAction((b: Any) => api.put('/api/v1/spend-policies', b), { success: 'Spend control saved', invalidate: [['spend-policies']] });
  if (q.isLoading || cats.isLoading) return <Loading />;
  const driverCats = (cats.data ?? []).filter((c) => c.driverFacing);
  return (
    <Card title="What drivers may charge to the fleet account" subtitle="Drivers pay on the fleet account within these limits; anything else they pay by UPI or cash and claim as an expense." padded={false}>
      <Table rows={driverCats} rowKey={(c) => c.code} columns={[
        { key: 'c', header: 'Category', render: (c: Any) => c.label },
        { key: 'p', header: '', render: (c: Any) => <PolicyRow cat={c.code} pol={(q.data ?? []).find((p) => p.category === c.code)} onSave={(b) => save.mutate(b)} /> },
      ]} />
    </Card>
  );
}

function PolicyRow({ cat, pol, onSave }: { cat: string; pol?: Any; onSave: (b: Any) => void }) {
  const [daily, setDaily] = useState(pol ? String(Number(pol.daily_limit_minor) / 100) : '1000');
  const [per, setPer] = useState(pol ? String(Number(pol.per_order_limit_minor) / 100) : '500');
  const active = !!pol?.active;
  const body = (on: boolean) => ({ category: cat, dailyLimitMinor: Math.round(Number(daily) * 100), perOrderLimitMinor: Math.round(Number(per) * 100), active: on });
  return (
    <div className="flex flex-wrap items-center justify-end gap-2 text-xs">
      <label className="flex items-center gap-1">Per order ₹<Input className="h-8 w-20 py-1" inputMode="numeric" value={per} onChange={(e) => setPer(e.target.value.replace(/\D/g, ''))} /></label>
      <label className="flex items-center gap-1">Per day ₹<Input className="h-8 w-20 py-1" inputMode="numeric" value={daily} onChange={(e) => setDaily(e.target.value.replace(/\D/g, ''))} /></label>
      {active && <Button size="sm" variant="secondary" onClick={() => onSave(body(true))}>Save</Button>}
      <Button size="sm" variant={active ? 'success' : 'secondary'} onClick={() => onSave(body(!active))}>{active ? 'Allowed' : 'Not allowed'}</Button>
    </div>
  );
}
