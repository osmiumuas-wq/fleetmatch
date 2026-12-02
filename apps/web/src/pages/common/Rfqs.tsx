// RFQs: shippers tender a set of lanes for a contract period; carriers bid per lane. Shared by both portals.

import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { PLACES, VEHICLE_CLASSES } from '@fleetmatch/shared';
import { FileSignature, Plus, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction, useBase } from '../../lib/hooks';
import { ago, dateOnly, dateTime } from '../../lib/format';
import { Badge, Button, Card, Empty, Field, Input, Loading, Modal, Page, Select, Table, Textarea } from '../../components/ui';

type Any = Record<string, any>;
export const RFQ_TONE: Record<string, 'brand' | 'warn' | 'good' | 'neutral'> = { OPEN: 'brand', CLOSED: 'warn', AWARDED: 'good', CANCELLED: 'neutral' };
const place = (c: string) => PLACES.find((p) => p.code === c)?.name ?? c;

export default function Rfqs() {
  const { me, can } = useAuth();
  const base = useBase();
  const shipper = me!.org.type === 'SHIPPER';
  const [open, setOpen] = useState(false);
  const q = useQuery({ queryKey: ['rfqs'], queryFn: () => api.get<Any[]>('/api/v1/rfqs') });
  return (
    <Page
      title={shipper ? 'Procurement (RFQs)' : 'Contract bids'}
      subtitle={shipper ? 'Put your lanes out to tender for a contract period. Carriers bid per lane; you compare price, on-time record and capacity side by side and award with one click — the winning rates become rate contracts.' : 'Shippers inviting bids for regular lanes. Bid per lane; you see your price rank while bidding, and how far you were from the winning rate afterwards.'}
      actions={shipper && can('shipment:create') && <Button icon={<Plus size={16} />} onClick={() => setOpen(true)}>New RFQ</Button>}
    >
      {q.isLoading ? <Loading /> : !q.data?.length ? (
        <Card><Empty icon={<FileSignature />} title={shipper ? 'No RFQs yet' : 'No open invitations'} body={shipper ? 'Tender your regular lanes once a year (or before peak season) to lock capacity at fair rates.' : 'When a shipper invites you, or opens an RFQ to all verified carriers, it appears here.'} /></Card>
      ) : (
        <Card padded={false}>
          <Table rows={q.data} columns={[
            { key: 't', header: 'RFQ', render: (r) => <Link to={`${base}/rfqs/${r.id}`} className="font-medium text-brand hover:underline">{r.title}</Link> },
            ...(shipper ? [] : [{ key: 's', header: 'Shipper', render: (r: Any) => r.shipper }]),
            { key: 'l', header: 'Lanes', align: 'right' as const, render: (r) => r.lanes },
            shipper ? { key: 'b', header: 'Bidders', align: 'right' as const, render: (r: Any) => r.bidders } : { key: 'm', header: 'My bids', align: 'right' as const, render: (r: Any) => r.my_bids },
            { key: 'p', header: 'Contract period', render: (r) => `${dateOnly(r.valid_from)} – ${dateOnly(r.valid_to)}` },
            { key: 'c', header: 'Bidding closes', render: (r) => (r.status === 'OPEN' ? <span title={dateTime(r.closes_at)}>in {ago(r.closes_at).replace(' ago', '')}</span> : dateTime(r.closes_at)) },
            { key: 'st', header: 'Status', render: (r) => <Badge tone={RFQ_TONE[r.status] ?? 'neutral'}>{r.status.toLowerCase()}</Badge> },
          ]} />
        </Card>
      )}
      {open && <NewRfq onClose={() => setOpen(false)} />}
    </Page>
  );
}

function NewRfq({ onClose }: { onClose: () => void }) {
  const base = useBase();
  const navigate = useNavigate();
  const inDays = (d: number) => new Date(Date.now() + d * 86_400_000).toISOString().slice(0, 10);
  const [f, setF] = useState({ title: '', closesDays: '3', validFrom: inDays(14), validTo: inDays(379), paymentTermsDays: '30', notes: '' });
  const [lanes, setLanes] = useState([{ originCode: 'MAA', destCode: 'BLR', vehicleClass: 'MCV_22FT', loadsPerMonth: '8', target: '' }]);
  const go = useAction(() => api.post<Any>('/api/v1/rfqs', {
    title: f.title, closesAt: new Date(Date.now() + Number(f.closesDays) * 86_400_000).toISOString(), validFrom: f.validFrom, validTo: f.validTo, paymentTermsDays: Number(f.paymentTermsDays), notes: f.notes || undefined,
    lanes: lanes.map((l) => ({ originCode: l.originCode, destCode: l.destCode, vehicleClass: l.vehicleClass, loadsPerMonth: Number(l.loadsPerMonth) || 1, targetRateMinor: l.target ? Math.round(Number(l.target) * 100) : null })),
  }), { success: (r) => `${r.ref} is open for bids`, invalidate: [['rfqs']], onSuccess: (r) => { onClose(); navigate(`${base}/rfqs/${r.id}`); } });
  const setLane = (i: number, k: string, v: string) => setLanes(lanes.map((l, j) => (j === i ? { ...l, [k]: v } : l)));
  return (
    <Modal open onClose={onClose} wide title="New RFQ" footer={<Button loading={go.isPending} disabled={f.title.trim().length < 3 || !lanes.length} onClick={() => go.mutate(undefined)}>Open for bids</Button>}>
      <div className="space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Title"><Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="FY27 South lanes" autoFocus /></Field>
          <Field label="Bidding open for"><Select value={f.closesDays} onChange={(e) => setF({ ...f, closesDays: e.target.value })}>{['1', '2', '3', '5', '7', '14'].map((d) => <option key={d} value={d}>{d} day{d === '1' ? '' : 's'}</option>)}</Select></Field>
          <Field label="Contract from"><Input type="date" value={f.validFrom} onChange={(e) => setF({ ...f, validFrom: e.target.value })} /></Field>
          <Field label="Contract to"><Input type="date" value={f.validTo} onChange={(e) => setF({ ...f, validTo: e.target.value })} /></Field>
          <Field label="Payment terms (days)"><Input inputMode="numeric" value={f.paymentTermsDays} onChange={(e) => setF({ ...f, paymentTermsDays: e.target.value.replace(/\D/g, '') })} /></Field>
        </div>
        <div>
          <div className="mb-2 text-sm font-semibold">Lanes</div>
          <div className="space-y-2">
            {lanes.map((l, i) => (
              <div key={i} className="grid grid-cols-2 items-end gap-2 rounded-xl border border-line p-2 sm:grid-cols-[1fr_1fr_1fr_90px_110px_32px]">
                <Field label="From"><Select value={l.originCode} onChange={(e) => setLane(i, 'originCode', e.target.value)}>{PLACES.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</Select></Field>
                <Field label="To"><Select value={l.destCode} onChange={(e) => setLane(i, 'destCode', e.target.value)}>{PLACES.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</Select></Field>
                <Field label="Truck"><Select value={l.vehicleClass} onChange={(e) => setLane(i, 'vehicleClass', e.target.value)}>{VEHICLE_CLASSES.map((v) => <option key={v.code} value={v.code}>{v.label}</option>)}</Select></Field>
                <Field label="Loads/month"><Input inputMode="numeric" value={l.loadsPerMonth} onChange={(e) => setLane(i, 'loadsPerMonth', e.target.value.replace(/\D/g, ''))} /></Field>
                <Field label="Target ₹ (optional)"><Input inputMode="numeric" value={l.target} onChange={(e) => setLane(i, 'target', e.target.value.replace(/\D/g, ''))} /></Field>
                <button type="button" onClick={() => setLanes(lanes.filter((_, j) => j !== i))} className="mb-1 grid h-9 w-8 place-items-center rounded-md text-ink-3 hover:bg-slate-100" aria-label={`Remove lane ${place(l.originCode)} to ${place(l.destCode)}`}><Trash2 size={15} /></button>
              </div>
            ))}
          </div>
          <Button size="sm" variant="ghost" icon={<Plus size={14} />} className="mt-2" onClick={() => setLanes([...lanes, { ...lanes[lanes.length - 1]!, destCode: 'HYD' }])}>Add lane</Button>
        </div>
        <Field label="Notes for carriers"><Textarea rows={2} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} placeholder="Rates all-inclusive of tolls; detention after 4 free hours" /></Field>
        <p className="text-xs text-ink-3">Every verified carrier can bid. Carriers see only their own price rank, never other bids.</p>
      </div>
    </Modal>
  );
}
