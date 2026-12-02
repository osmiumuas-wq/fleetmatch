import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Gavel, Leaf, ShieldCheck, Truck, XCircle } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction, useBase } from '../../lib/hooks';
import { dateTime, duration, kg, km, money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, ErrorState, Field, KeyVal, Loading, Modal, Page, StatePill, Table, Textarea } from '../../components/ui';
import { MapView } from '../../components/map';
import { PaperworkPanel } from '../../components/paperwork';

type Any = Record<string, any>;

export default function ShipmentDetail() {
  const { id } = useParams();
  const base = useBase();
  const { can } = useAuth();
  const [cancel, setCancel] = useState(false);
  const [reason, setReason] = useState('');
  const q = useQuery({ queryKey: ['shipment', id], queryFn: () => api.get<Any>(`/api/v1/shipments/${id}`), refetchInterval: 20_000 });
  const doCancel = useAction(() => api.post<Any>(`/api/v1/shipments/${id}/cancel`, { reason }), { success: (r: Any) => (r.cancellationFeeMinor ? `Cancelled · late-cancellation charge ${money(r.cancellationFeeMinor)}` : 'Cancelled at no charge'), invalidate: [['shipment', id], ['shipments']], onSuccess: () => setCancel(false) });
  const insure = useAction(() => api.post<Any>(`/api/v1/shipments/${id}/insurance`), { success: (r: Any) => `Insured · policy ${r.policy_no}, premium ${money(r.premium_minor)}`, invalidate: [['shipment', id]] });
  if (q.isLoading) return <Loading />;
  if (q.error) return <Page title="Shipment"><ErrorState error={q.error} /></Page>;
  const s = q.data!;
  const trip = s.trips?.[0];
  const tender = s.tenders?.[0];
  const cancellable = !['CANCELLED', 'COMPLETED', 'DELIVERED', 'EXPIRED', 'IN_TRANSIT'].includes(s.status) && can('shipment:cancel');
  return (
    <Page
      back={<Link to={`${base}/shipments`} className="mb-3 inline-flex items-center gap-1 text-sm text-ink-3 hover:text-ink"><ArrowLeft size={15} /> Shipments</Link>}
      title={<span className="flex flex-wrap items-center gap-2">{s.ref} <StatePill state={s.status} />{s.kind !== 'FTL' && <Badge tone="serious">{titleCase(s.kind)}</Badge>}</span>}
      subtitle={`${s.origin.name} → ${s.destination.name} · ${km(s.distance_km)} · booked ${dateTime(s.created_at)}`}
      actions={<>
        {trip && <Link to={`${base}/trips/${trip.id}`}><Button icon={<Truck size={15} />}>Open live trip</Button></Link>}
        {!s.insurance_opted && can('shipment:create') && !['CANCELLED', 'COMPLETED'].includes(s.status) && <Button variant="secondary" icon={<ShieldCheck size={15} />} onClick={() => insure.mutate(undefined)} loading={insure.isPending}>Insure cargo</Button>}
        {cancellable && <Button variant="secondary" icon={<XCircle size={15} />} onClick={() => setCancel(true)}>Cancel</Button>}
      </>}
    >
      <div className="grid gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          <MapView height={300} markers={[{ id: 'o', lat: s.origin_lat, lon: s.origin_lon, kind: 'origin', label: s.origin.name }, { id: 'd', lat: s.dest_lat, lon: s.dest_lon, kind: 'dest', label: s.destination.name }]} lines={[{ id: 'l', coords: [[s.origin_lon, s.origin_lat], [s.dest_lon, s.dest_lat]], dashed: true, color: '#64748b', width: 2 }]} />
          {s.status === 'TENDERING' && tender && (
            <Callout tone="info" title={tender.phase === 'CONTRACT' ? 'Offered to your contract carriers first' : tender.mode === 'BID' ? 'Reverse auction running' : 'Open to verified carriers'}>
              {tender.phase === 'CONTRACT' ? `Priority window until ${dateTime(tender.phase_ends_at)}, then the spot market.` : tender.mode === 'BID' ? `${s.activeBids} bid(s) so far. Bidding closes ${dateTime(tender.phase_ends_at)}; the best value adjusted for carrier trust wins.` : 'Carriers see a payout offer that improves as pickup approaches (never beyond the price you were quoted).'} Expires {dateTime(tender.expires_at)} if nobody accepts — you are not charged.
            </Callout>
          )}
          {s.status === 'EXPIRED' && <Callout tone="warn" title="No carrier confirmed in time">Re-book with a wider pickup window. You were not charged.</Callout>}
          <Card title="Tender & trip history" padded={false}>
            <Table rows={[...(s.tenders ?? []).map((t: Any) => ({ ...t, kind: 'Tender' })), ...(s.trips ?? []).map((t: Any) => ({ ...t, kind: 'Trip', status: t.state }))]} columns={[{ key: 'k', header: 'Type', render: (r: Any) => r.kind }, { key: 'r', header: 'Ref', render: (r: Any) => (r.kind === 'Trip' ? <Link className="font-medium text-brand hover:underline" to={`${base}/trips/${r.id}`}>{r.ref}</Link> : r.ref) }, { key: 's', header: 'Status', render: (r: Any) => <StatePill state={r.status} /> }, { key: 'm', header: 'Detail', render: (r: Any) => (r.kind === 'Tender' ? `${titleCase(r.mode)} · ${titleCase(r.phase)}` : `Mode ${r.execution_mode} · proof ${r.pod_grade ?? '—'}`) }, { key: 'c', header: 'Created', render: (r: Any) => dateTime(r.created_at) }]} />
          </Card>
          {s.status !== 'CANCELLED' && <PaperworkPanel shipmentId={s.id} tripId={trip?.id ?? null} />}
          {(s.related ?? []).length > 0 && (
            <Card title="Linked shipments">
              <ul className="space-y-1 text-sm">{s.related.map((r: Any) => <li key={r.id}><Link to={`${base}/shipments/${r.id}`} className="text-brand hover:underline">{r.ref}</Link> · {titleCase(r.kind)} · <StatePill state={r.status} /></li>)}</ul>
            </Card>
          )}
        </div>
        <div className="space-y-4">
          <Card title="Price">
            <div className="text-2xl font-semibold tabular">{money(s.total_minor)}</div>
            <div className="mt-1 text-xs text-ink-3">{money(s.price_minor)} + GST {money(s.tax_minor)} · {s.settlement_track === 'PA_ESCROW' ? 'escrow' : 'invoice + UTR'}</div>
            {s.quote?.benchmark?.source === 'MARKET_INDEX' && <div className="mt-2 text-xs text-ink-3">Benchmarked against {s.quote.benchmark.samples} recent trips on this lane</div>}
          </Card>
          <Card title="Cargo">
            <KeyVal items={[['Commodity', s.commodity ?? titleCase(s.cargo_type)], ['Weight', kg(s.weight_kg)], ['Packages', s.packages ?? '—'], ['Value', money(s.cargo_value_minor)], ['Vehicle', titleCase(s.vehicle_class)], ['Body', titleCase(s.body_type)], ['E-way bill', s.ewb_required ? 'Required' : 'Not required'], ['Insurance', s.insurance_opted ? 'Covered' : 'None']]} />
          </Card>
          <Card title="Schedule">
            <KeyVal cols={1} items={[['Pickup window', `${dateTime(s.pickup_from)} – ${dateTime(s.pickup_to)}`], ['Deliver by', dateTime(s.deliver_by)], ['Transit estimate', duration(s.transit_min)], ['Consignee', s.consignee?.name ? `${s.consignee.name} ${s.consignee.phoneMasked ?? ''}` : '—']]} />
          </Card>
          {s.carbon && <Card title={<span className="inline-flex items-center gap-1.5"><Leaf size={15} className="text-good" /> Carbon estimate</span>}><KeyVal items={[['Well-to-wheel', `${s.carbon.wtwKg} kg CO₂e`], ['Intensity', `${s.carbon.intensityGPerTkm} g/t·km`], ['Fuel', `${s.carbon.litres} L`]]} /><p className="mt-2 text-[11px] text-ink-3">{s.carbon.method}</p></Card>}
          {trip && can('dispute:raise') && <Link to={`${base}/trips/${trip.id}`} className="flex items-center gap-2 text-sm text-ink-3 hover:text-ink"><Gavel size={14} /> Problems with delivery? Raise a dispute from the trip.</Link>}
        </div>
      </div>
      <Modal open={cancel} onClose={() => setCancel(false)} title="Cancel shipment" footer={<Button variant="danger" onClick={() => doCancel.mutate(undefined)} disabled={reason.length < 3} loading={doCancel.isPending}>Cancel shipment</Button>}>
        <p className="mb-3 text-sm text-ink-3">Cancelling within 4 hours of pickup, or after the truck has started towards you, carries a disclosed charge (10%, minimum ₹1,000) that compensates the carrier. Any escrowed amount above that is refunded to the original payment source.</p>
        <Field label="Reason"><Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      </Modal>
    </Page>
  );
}
