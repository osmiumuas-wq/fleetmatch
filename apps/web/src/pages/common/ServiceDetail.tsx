import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, BadgeCheck, Minus, Plus, Star } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction, useBase } from '../../lib/hooks';
import { money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Empty, Field, Input, KeyVal, Loading, Modal, Page, Select, Textarea } from '../../components/ui';
import { MapView } from '../../components/map';

type Any = Record<string, any>;

export default function ServiceDetail() {
  const { id } = useParams();
  const base = useBase();
  const { can } = useAuth();
  const q = useQuery({ queryKey: ['service', id], queryFn: () => api.get<Any>(`/api/v1/services/${id}`) });
  const cats = useQuery({ queryKey: ['service-categories'], queryFn: () => api.get<Any[]>('/api/v1/services/categories'), staleTime: 300_000 });
  const [cart, setCart] = useState<Record<string, number>>({});
  const [when, setWhen] = useState('');
  const [notes, setNotes] = useState('');
  const [payment, setPayment] = useState('FLEET_ACCOUNT');
  const [placed, setPlaced] = useState<Any | null>(null);
  const place = useAction(
    () => api.post<Any>('/api/v1/orders', { servicePointId: id, lines: Object.entries(cart).filter(([, n]) => n > 0).map(([offeringId, qty]) => ({ offeringId, qty })), scheduledFor: when ? new Date(when).toISOString() : undefined, notes: notes || undefined, paymentMethod: payment }),
    {
      invalidate: [['orders']],
      onSuccess: (r: Any) => {
        try { localStorage.setItem(`fm-order-code-${r.id}`, r.verificationCode); } catch { /* storage unavailable */ }
        setPlaced(r);
        setCart({});
      },
    },
  );
  if (q.isLoading) return <Loading />;
  const s = q.data!;
  const cat = (cats.data ?? []).find((c) => c.code === s.category);
  const booking = cat?.mode === 'BOOKING';
  const items = (s.offerings as Any[]) ?? [];
  const subtotal = items.reduce((sum, o) => sum + (cart[o.id] ?? 0) * Number(o.price_minor), 0);
  const gst = items.reduce((sum, o) => sum + Math.round(((cart[o.id] ?? 0) * Number(o.price_minor) * (o.gst_rate_bps === 1800 || o.gst_rate_bps === 500 ? o.gst_rate_bps : 0)) / 10000), 0);
  const count = Object.values(cart).reduce((a, b) => a + b, 0);
  const setQty = (oid: string, n: number) => setCart({ ...cart, [oid]: Math.max(0, Math.min(99, n)) });
  return (
    <Page back={<Link to={`${base}/services`} className="mb-3 inline-flex items-center gap-1 text-sm text-ink-3 hover:text-ink"><ArrowLeft size={15} /> Services</Link>} title={<span className="flex items-center gap-2">{s.name}{s.verified && <BadgeCheck size={20} className="text-good" aria-label="Verified" />}</span>} subtitle={`${cat?.label ?? titleCase(s.category)} · ${s.partner_name}${s.address ? ` · ${s.address}` : ''}`}>
      <div className="grid gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          {s.status !== 'ACTIVE' && <Callout tone="warn">This listing is paused and not taking orders right now.</Callout>}
          {s.description && <p className="text-sm text-ink-2">{s.description}</p>}
          <Card title={booking ? 'Book' : cat?.mode === 'DISPATCH' ? 'Request' : 'Menu'} padded={false}>
            {!items.length ? <Empty title="No items listed yet" /> : (
              <ul className="divide-y divide-line">
                {items.map((o) => (
                  <li key={o.id} className="flex items-center justify-between gap-3 px-4 py-3">
                    <div className="min-w-0"><div className="font-medium">{o.name}</div><div className="text-xs text-ink-3">{money(o.price_minor)} / {o.unit}{o.description ? ` · ${o.description}` : ''}</div></div>
                    {o.available ? (
                      <div className="flex items-center gap-2">
                        <Button size="sm" variant="secondary" aria-label="Fewer" onClick={() => setQty(o.id, (cart[o.id] ?? 0) - 1)} disabled={!cart[o.id]}><Minus size={14} /></Button>
                        <span className="w-6 text-center tabular">{cart[o.id] ?? 0}</span>
                        <Button size="sm" variant="secondary" aria-label="More" onClick={() => setQty(o.id, (cart[o.id] ?? 0) + 1)}><Plus size={14} /></Button>
                      </div>
                    ) : <Badge tone="warn">unavailable</Badge>}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
        <div className="space-y-4">
          <Card title="Your order">
            <KeyVal cols={1} items={[['Items', count], ['Subtotal', money(subtotal)], ['GST', money(gst)], ['Total', <span className="text-base">{money(subtotal + gst)}</span>]]} />
            <div className="mt-4 space-y-3">
              {booking && <Field label="Date & time"><Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} /></Field>}
              <Field label="Pay with"><Select value={payment} onChange={(e) => setPayment(e.target.value)}><option value="FLEET_ACCOUNT">Fleet account</option><option value="UPI">UPI at the counter</option><option value="CASH">Cash</option></Select></Field>
              <Field label="Note to provider"><Textarea rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
              <Button className="w-full" onClick={() => place.mutate(undefined)} disabled={!count || s.status !== 'ACTIVE' || !can('market:order') || (booking && !when)} loading={place.isPending}>{booking ? 'Book now' : 'Place order'}</Button>
            </div>
          </Card>
          <Card title="Details">
            <KeyVal cols={1} items={[['Hours', s.open_24x7 ? 'Open 24×7' : s.open_hours ?? '—'], ['Rating', s.rating_count ? <span className="inline-flex items-center gap-1"><Star size={13} className="text-amber-500" />{Number(s.rating_avg).toFixed(1)} from {s.rating_count}</span> : 'No ratings yet'], ['Partner trust', s.trust_score], ['Amenities', (s.amenities ?? []).join(', ') || '—']]} />
          </Card>
          <MapView height={220} markers={[{ id: s.id, lat: s.lat, lon: s.lon, kind: 'service', label: s.name }]} zoom={11} />
        </div>
      </div>
      <Modal open={!!placed} onClose={() => setPlaced(null)} title={`${placed?.ref ?? ''} placed`} footer={<Button onClick={() => setPlaced(null)}>Done</Button>}>
        <p className="text-sm text-ink-2">Total {money(placed?.totalMinor)}. Give this code to the provider only once you have received the service:</p>
        <div className="my-4 text-center font-mono text-4xl font-semibold tracking-[0.4em]">{placed?.verificationCode}</div>
        <p className="text-xs text-ink-3">It stays visible under Services → My orders on this device.</p>
      </Modal>
    </Page>
  );
}
