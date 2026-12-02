import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Plus, Store } from 'lucide-react';
import { api } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { money, titleCase } from '../../lib/format';
import { Badge, Button, Card, Empty, Field, Input, Loading, Modal, Page, Select, StatePill, Table, Textarea } from '../../components/ui';

type Any = Record<string, any>;

export default function Listings() {
  const [addPoint, setAddPoint] = useState(false);
  const [addItem, setAddItem] = useState<string | null>(null);
  const q = useQuery({ queryKey: ['listings'], queryFn: () => api.get<Any[]>('/api/v1/partner/service-points') });
  const patchPoint = useAction((a: { id: string; body: Any }) => api.patch(`/api/v1/partner/service-points/${a.id}`, a.body), { success: 'Listing updated', invalidate: [['listings']] });
  const patchItem = useAction((a: { id: string; body: Any }) => api.patch(`/api/v1/partner/offerings/${a.id}`, a.body), { success: 'Item updated', invalidate: [['listings']] });
  if (q.isLoading) return <Loading />;
  const points = q.data ?? [];
  return (
    <Page title="Listings" subtitle="What fleets and drivers can find, order and book. New listings stay unverified until FleetMatch checks your documents." actions={<Button icon={<Plus size={15} />} onClick={() => setAddPoint(true)}>Add listing</Button>}>
      {!points.length && <Card><Empty icon={<Store />} title="No listings yet" body="Add your dhaba, parking yard, workshop, weighbridge or other service to start receiving orders." /></Card>}
      <div className="space-y-4">
        {points.map((p) => (
          <Card
            key={p.id}
            padded={false}
            title={<span className="flex flex-wrap items-center gap-2">{p.name} <StatePill state={p.status} /> {p.verified ? <Badge tone="good">verified {p.verification_tier}</Badge> : <Badge tone="warn">verification pending</Badge>}</span>}
            subtitle={`${titleCase(p.category)}${p.address ? ` · ${p.address}` : ''}${p.open_24x7 ? ' · open 24×7' : p.open_hours ? ` · ${p.open_hours}` : ''}`}
            action={
              <div className="flex flex-wrap items-center justify-end gap-1.5">
                {p.capacity !== null && <Capacity p={p} onSave={(n) => patchPoint.mutate({ id: p.id, body: { available: n } })} />}
                <Button size="sm" variant="secondary" onClick={() => patchPoint.mutate({ id: p.id, body: { status: p.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE' } })}>{p.status === 'ACTIVE' ? 'Pause' : 'Resume'}</Button>
                <Button size="sm" onClick={() => setAddItem(p.id)}>Add item</Button>
              </div>
            }
          >
            <Table rows={p.offerings as Any[]} empty={<Empty title="No items yet" body="Add what customers can order or book here." />} columns={[
              { key: 'n', header: 'Item', render: (o) => <div><div className="font-medium">{o.name}</div>{o.description && <div className="text-xs text-ink-3">{o.description}</div>}</div> },
              { key: 'u', header: 'Unit', render: (o) => o.unit },
              { key: 'p', header: 'Price', align: 'right', render: (o) => money(o.price_minor) },
              { key: 'g', header: 'GST', align: 'right', render: (o) => `${Math.round(o.gst_rate_bps / 100)}%` },
              { key: 'a', header: 'Availability', align: 'right', render: (o) => <Button size="sm" variant={o.available ? 'secondary' : 'ghost'} onClick={() => patchItem.mutate({ id: o.id, body: { available: !o.available } })}>{o.available ? 'In stock' : 'Out of stock'}</Button> },
            ]} />
          </Card>
        ))}
      </div>
      <AddPointModal open={addPoint} onClose={() => setAddPoint(false)} />
      <AddItemModal pointId={addItem} onClose={() => setAddItem(null)} />
    </Page>
  );
}

function Capacity({ p, onSave }: { p: Any; onSave: (n: number) => void }) {
  const [v, setV] = useState(String(p.available ?? p.capacity ?? 0));
  return (
    <label className="flex items-center gap-1 text-xs text-ink-3">
      Free
      <Input className="h-8 w-16 py-1 text-center" value={v} inputMode="numeric" onChange={(e) => setV(e.target.value.replace(/\D/g, ''))} onBlur={() => v !== '' && Number(v) !== Number(p.available) && onSave(Math.min(Number(v), Number(p.capacity)))} />
      / {p.capacity}
    </label>
  );
}

function AddPointModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const cats = useQuery({ queryKey: ['service-categories'], queryFn: () => api.get<Any[]>('/api/v1/services/categories'), enabled: open });
  const places = useQuery({ queryKey: ['places-all'], queryFn: () => api.get<Any[]>('/api/v1/places?limit=200'), enabled: open });
  const [f, setF] = useState({ category: '', name: '', description: '', placeCode: '', address: '', open24x7: true, openHours: '', capacity: '', priceFrom: '' });
  const place = (places.data ?? []).find((x) => x.code === f.placeCode);
  const act = useAction(
    () => api.post('/api/v1/partner/service-points', {
      category: f.category, name: f.name, description: f.description || undefined, lat: place!.lat, lon: place!.lon, placeCode: f.placeCode, address: f.address || undefined,
      open24x7: f.open24x7, openHours: f.open24x7 ? undefined : f.openHours || undefined, capacity: f.capacity ? Number(f.capacity) : undefined, priceFromMinor: f.priceFrom ? Math.round(Number(f.priceFrom) * 100) : undefined,
    }),
    { success: 'Listing created — submit your documents to get verified', invalidate: [['listings']], onSuccess: onClose },
  );
  return (
    <Modal open={open} onClose={onClose} wide title="Add a listing" footer={<Button onClick={() => act.mutate(undefined)} disabled={!f.category || f.name.length < 3 || !place} loading={act.isPending}>Create listing</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Category"><Select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}><option value="">Choose…</option>{(cats.data ?? []).map((c) => <option key={c.code} value={c.code}>{c.label}</option>)}</Select></Field>
        <Field label="Name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Location"><Select value={f.placeCode} onChange={(e) => setF({ ...f, placeCode: e.target.value })}><option value="">Choose…</option>{(places.data ?? []).map((x) => <option key={x.code} value={x.code}>{x.name}</option>)}</Select></Field>
        <Field label="Address"><Input value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} /></Field>
        <Field label="Capacity (spots/bays, optional)"><Input inputMode="numeric" value={f.capacity} onChange={(e) => setF({ ...f, capacity: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Price from (₹, optional)"><Input inputMode="decimal" value={f.priceFrom} onChange={(e) => setF({ ...f, priceFrom: e.target.value })} /></Field>
        <label className="flex items-center gap-2 text-sm sm:col-span-2"><input type="checkbox" checked={f.open24x7} onChange={(e) => setF({ ...f, open24x7: e.target.checked })} /> Open 24×7</label>
        {!f.open24x7 && <Field label="Opening hours"><Input placeholder="06:00–23:00" value={f.openHours} onChange={(e) => setF({ ...f, openHours: e.target.value })} /></Field>}
        <Field label="Description" className="sm:col-span-2"><Textarea rows={2} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
      </div>
    </Modal>
  );
}

function AddItemModal({ pointId, onClose }: { pointId: string | null; onClose: () => void }) {
  const [f, setF] = useState({ name: '', description: '', unit: 'each', price: '', gstRateBps: '500' });
  const act = useAction(
    () => api.post(`/api/v1/partner/service-points/${pointId}/offerings`, { name: f.name, description: f.description || undefined, unit: f.unit, priceMinor: Math.round(Number(f.price) * 100), gstRateBps: Number(f.gstRateBps) }),
    { success: 'Item added', invalidate: [['listings']], onSuccess: () => { setF({ name: '', description: '', unit: 'each', price: '', gstRateBps: '500' }); onClose(); } },
  );
  return (
    <Modal open={!!pointId} onClose={onClose} title="Add an item" footer={<Button onClick={() => act.mutate(undefined)} disabled={f.name.length < 2 || !(Number(f.price) >= 0) || f.price === ''} loading={act.isPending}>Add item</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" className="sm:col-span-2"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Unit"><Select value={f.unit} onChange={(e) => setF({ ...f, unit: e.target.value })}>{['each', 'plate', 'night', 'hour', 'litre', 'kg', 'trip', 'job'].map((u) => <option key={u}>{u}</option>)}</Select></Field>
        <Field label="Price (₹)"><Input inputMode="decimal" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} /></Field>
        <Field label="GST rate"><Select value={f.gstRateBps} onChange={(e) => setF({ ...f, gstRateBps: e.target.value })}><option value="0">Exempt (0%)</option><option value="500">5%</option><option value="1800">18%</option></Select></Field>
        <Field label="Description" className="sm:col-span-2"><Textarea rows={2} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
      </div>
    </Modal>
  );
}
