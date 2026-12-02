import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PLACES, VEHICLE_CLASSES } from '@fleetmatch/shared';
import { FileText, Plus, Trash2 } from 'lucide-react';
import { api } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { dateOnly, money, titleCase } from '../../lib/format';
import { Badge, Button, Card, Empty, Field, Input, Loading, Modal, Page, Select, Table } from '../../components/ui';

type Any = Record<string, any>;

export default function Contracts() {
  const [open, setOpen] = useState(false);
  const q = useQuery({ queryKey: ['contracts'], queryFn: () => api.get<Any[]>('/api/v1/contracts') });
  return (
    <Page title="Contracts" subtitle="Versioned lane rate cards, SLA terms and preferred carriers. Contract lanes are offered to your carriers first, then the spot market." actions={<Button icon={<Plus size={16} />} onClick={() => setOpen(true)}>New contract</Button>}>
      {q.isLoading ? <Loading /> : !q.data?.length ? <Card><Empty icon={<FileText />} title="No contracts yet" body="Lock lane rates with your regular carriers. Bookings on these lanes use the contracted price automatically." /></Card> : (
        <div className="space-y-4">
          {q.data.map((c) => (
            <Card key={c.id} title={<span className="flex items-center gap-2">{c.name} <Badge tone={c.status === 'ACTIVE' ? 'good' : 'neutral'}>{c.status.toLowerCase()}</Badge> <Badge>v{c.version}</Badge></span>} subtitle={`${dateOnly(c.valid_from)} – ${dateOnly(c.valid_to)} · payment ${c.payment_terms_days} days${c.days_to_expiry <= 45 && c.status === 'ACTIVE' ? ` · renews in ${c.days_to_expiry} days` : ''}`} padded={false}>
              <div className="grid gap-4 p-4 lg:grid-cols-3">
                <div className="lg:col-span-2">
                  <Table rows={c.lanes} dense columns={[{ key: 'l', header: 'Lane', render: (l: Any) => `${PLACES.find((p) => p.code === l.origin_code)?.name ?? l.origin_code} → ${PLACES.find((p) => p.code === l.dest_code)?.name ?? l.dest_code}` }, { key: 'v', header: 'Vehicle', render: (l: Any) => titleCase(l.vehicle_class) }, { key: 'r', header: 'Rate / trip', align: 'right', render: (l: Any) => money(l.rate_minor) }]} />
                </div>
                <div className="space-y-3 text-sm">
                  <div><div className="text-xs text-ink-3">Service levels</div>{Object.entries(c.sla ?? {}).map(([k, v]) => <div key={k} className="flex justify-between"><span>{titleCase(k.replace(/([A-Z])/g, '_$1'))}</span><span className="font-medium">{String(v)}</span></div>)}</div>
                  <div><div className="text-xs text-ink-3">Preferred carriers (in priority order)</div>{(c.carriers ?? []).map((o: Any) => <div key={o.id} className="flex justify-between"><span>{o.name}</span><Badge tone={o.trust_score >= 75 ? 'good' : 'warn'}>trust {o.trust_score}</Badge></div>)}</div>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
      <NewContract open={open} onClose={() => setOpen(false)} />
    </Page>
  );
}

function NewContract({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [name, setName] = useState('');
  const [from, setFrom] = useState(new Date().toISOString().slice(0, 10));
  const [to, setTo] = useState(new Date(Date.now() + 365 * 86400_000).toISOString().slice(0, 10));
  const [lanes, setLanes] = useState([{ originCode: 'TUP', destCode: 'MAA', vehicleClass: 'MCV_22FT', rate: 38000 }]);
  const [carriers, setCarriers] = useState<string[]>([]);
  const dir = useQuery({ queryKey: ['carriers'], queryFn: () => api.get<Any[]>('/api/v1/carriers'), enabled: open });
  const act = useAction(() => api.post('/api/v1/contracts', { name, validFrom: from, validTo: to, preferredCarriers: carriers, sla: { onTimePickupPct: 95, onTimeDeliveryPct: 93, podWithinHours: 24, detentionFreeHours: 4 }, lanes: lanes.map((l) => ({ originCode: l.originCode, destCode: l.destCode, vehicleClass: l.vehicleClass, rateMinor: Math.round(l.rate * 100) })) }), { success: 'Contract created', invalidate: [['contracts']], onSuccess: onClose });
  return (
    <Modal wide open={open} onClose={onClose} title="New contract" footer={<Button onClick={() => act.mutate(undefined)} disabled={name.length < 3 || !lanes.length} loading={act.isPending}>Create contract</Button>}>
      <div className="grid gap-4 sm:grid-cols-3">
        <Field label="Name" className="sm:col-span-3"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="South India lanes FY27" /></Field>
        <Field label="Valid from"><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="Valid to"><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
      </div>
      <div className="mt-4 space-y-2">
        <div className="text-xs font-medium text-ink-2">Lanes</div>
        {lanes.map((l, i) => (
          <div key={i} className="grid grid-cols-2 gap-2 sm:grid-cols-[1fr_1fr_1fr_8rem_auto]">
            <Select value={l.originCode} onChange={(e) => setLanes(lanes.map((x, j) => (j === i ? { ...x, originCode: e.target.value } : x)))}>{PLACES.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</Select>
            <Select value={l.destCode} onChange={(e) => setLanes(lanes.map((x, j) => (j === i ? { ...x, destCode: e.target.value } : x)))}>{PLACES.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</Select>
            <Select value={l.vehicleClass} onChange={(e) => setLanes(lanes.map((x, j) => (j === i ? { ...x, vehicleClass: e.target.value } : x)))}>{VEHICLE_CLASSES.map((v) => <option key={v.code} value={v.code}>{v.label}</option>)}</Select>
            <Input type="number" value={l.rate} onChange={(e) => setLanes(lanes.map((x, j) => (j === i ? { ...x, rate: Number(e.target.value) } : x)))} aria-label="Rate in rupees" />
            <Button variant="ghost" size="sm" onClick={() => setLanes(lanes.filter((_, j) => j !== i))} aria-label="Remove lane"><Trash2 size={15} /></Button>
          </div>
        ))}
        <Button variant="secondary" size="sm" icon={<Plus size={14} />} onClick={() => setLanes([...lanes, { originCode: 'BLR', destCode: 'HYD', vehicleClass: 'MCV_22FT', rate: 45000 }])}>Add lane</Button>
      </div>
      <div className="mt-4">
        <div className="mb-1 text-xs font-medium text-ink-2">Preferred carriers (priority window before spot)</div>
        <div className="flex flex-wrap gap-2">
          {(dir.data ?? []).map((c) => (
            <button key={c.id} type="button" onClick={() => setCarriers(carriers.includes(c.id) ? carriers.filter((x) => x !== c.id) : [...carriers, c.id])} className={`rounded-full border px-3 py-1 text-sm ${carriers.includes(c.id) ? 'border-ink bg-ink text-white' : 'border-line hover:bg-slate-50'}`}>{c.name} · {c.trust_score}</button>
          ))}
        </div>
      </div>
    </Modal>
  );
}
