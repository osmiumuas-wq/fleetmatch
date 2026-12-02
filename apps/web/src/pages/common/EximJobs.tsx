import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Anchor, Clock, Container, FileStack, Plus } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction, useBase } from '../../lib/hooks';
import { ago, dateTime, milestoneLabel, money, titleCase } from '../../lib/format';
import { Badge, Button, Card, Countdown, Empty, Field, Grid, Input, Loading, Modal, Page, Select, Stat, StatePill, Table, Textarea } from '../../components/ui';

type Any = Record<string, any>;

export default function EximJobs() {
  const nav = useNavigate();
  const base = useBase();
  const { can, me } = useAuth();
  const [open, setOpen] = useState(false);
  const q = useQuery({ queryKey: ['exim-jobs'], queryFn: () => api.get<Any[]>('/api/v1/exim/jobs'), refetchInterval: 60_000 });
  if (q.isLoading) return <Loading />;
  const rows = q.data ?? [];
  const live = rows.filter((r) => ['OPEN', 'IN_PROGRESS'].includes(r.status));
  const accrued = rows.reduce((s, r) => s + Number(r.accruedMinor), 0);
  const partner = me?.org.type === 'PARTNER';
  return (
    <Page title={partner ? 'Customs jobs' : 'EXIM & ports'} subtitle={partner ? 'Jobs where you are the customs broker: filings, milestones and cut-offs for your clients.' : 'Export and import containers end to end: customs filings, VGM, port milestones, cut-offs and detention & demurrage — with your customs broker on the same page.'} actions={can('shipment:create') && <Button icon={<Plus size={15} />} onClick={() => setOpen(true)}>New EXIM job</Button>}>
      <Grid cols={4}>
        <Stat label="Live jobs" value={live.length} icon={<Anchor size={16} />} tone="brand" />
        <Stat label="Containers" value={live.reduce((s, r) => s + r.containers, 0)} icon={<Container size={16} />} />
        <Stat label="Documents pending" value={live.reduce((s, r) => s + r.docsPending, 0)} icon={<FileStack size={16} />} tone="warn" />
        <Stat label="D&D accrued" value={money(accrued, { compact: true })} hint="Detention + demurrage beyond free time" icon={<Clock size={16} />} tone={accrued ? 'bad' : 'good'} />
      </Grid>
      <Card className="mt-4" padded={false}>
        <Table rows={rows} onRowClick={(r) => nav(`${base}/exim/${r.id}`)} empty={<Empty icon={<Anchor />} title="No EXIM jobs yet" body="Create one for each booking or bill of lading." />} columns={[
          { key: 'r', header: 'Job', render: (r: Any) => <div><div className="font-medium">{r.ref}</div><div className="text-xs text-ink-3">{titleCase(r.direction)} · {r.commodity ?? '—'}</div></div> },
          { key: 'p', header: 'Port / vessel', render: (r: Any) => <div><div>{r.port?.name}</div><div className="text-xs text-ink-3">{r.vessel ?? '—'} {r.voyage ?? ''}</div></div> },
          { key: 'pt', header: partner ? 'Client' : 'Customs broker', render: (r: Any) => <span className="text-xs">{partner ? r.owner?.name : r.cha?.name ?? <span className="text-ink-3">none</span>}</span> },
          { key: 'd', header: 'ETD / ETA', render: (r: Any) => dateTime(r.direction === 'EXPORT' ? r.etd : r.eta) },
          { key: 'c', header: 'Next cut-off', render: (r: Any) => (r.nextCutoff ? <span className={new Date(r.nextCutoff.at) < new Date() ? 'font-medium text-critical' : ''}>{titleCase(r.nextCutoff.key.replace('Cutoff', ''))} · {new Date(r.nextCutoff.at) < new Date() ? 'missed' : <Countdown to={r.nextCutoff.at} />}</span> : '—') },
          { key: 'e', header: 'Last milestone', render: (r: Any) => (r.lastEvent ? <div className="text-xs"><div>{milestoneLabel(r.lastEvent.event)}</div><div className="text-ink-3">{ago(r.lastEvent.at)}</div></div> : '—') },
          { key: 'k', header: 'Docs pending', align: 'right', render: (r: Any) => (r.docsPending ? <Badge tone="warn">{r.docsPending}</Badge> : <Badge tone="good">0</Badge>) },
          { key: 'a', header: 'D&D', align: 'right', render: (r: Any) => (Number(r.accruedMinor) ? <span className="font-medium text-critical">{money(r.accruedMinor)}</span> : '—') },
          { key: 's', header: 'Status', render: (r: Any) => <StatePill state={r.status === 'IN_PROGRESS' ? 'IN_TRANSIT' : r.status} label={titleCase(r.status)} /> },
        ]} />
      </Card>
      <NewJob open={open} onClose={() => setOpen(false)} onCreated={(id) => nav(`${base}/exim/${id}`)} />
    </Page>
  );
}

function NewJob({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (id: string) => void }) {
  const ref = useQuery({ queryKey: ['paperwork-ref'], queryFn: () => api.get<Any>('/api/v1/paperwork/reference'), staleTime: Infinity, enabled: open });
  const brokers = useQuery({ queryKey: ['exim-brokers'], queryFn: () => api.get<Any[]>('/api/v1/exim/brokers'), enabled: open });
  const [f, setF] = useState({ direction: 'EXPORT', portCode: 'INNSA1', shippingLine: '', vessel: '', voyage: '', bookingNo: '', blNo: '', date: '', commodity: '', hsCode: '', cargoType: 'GENERAL', value: '', incoterm: 'FOB', chaOrgId: '', ftaClaim: false, agri: false, notes: '' });
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const create = useAction(() => api.post<Any>('/api/v1/exim/jobs', {
    direction: f.direction, portCode: f.portCode, shippingLine: f.shippingLine || undefined, vessel: f.vessel || undefined, voyage: f.voyage || undefined, bookingNo: f.bookingNo || undefined, blNo: f.blNo || undefined,
    etd: f.direction === 'EXPORT' && f.date ? new Date(f.date).toISOString() : undefined, eta: f.direction === 'IMPORT' && f.date ? new Date(f.date).toISOString() : undefined,
    commodity: f.commodity || undefined, hsCode: f.hsCode || undefined, cargoType: f.cargoType, cargoValueMinor: f.value ? Math.round(Number(f.value) * 100) : undefined, incoterm: f.incoterm, chaOrgId: f.chaOrgId || null, ftaClaim: f.ftaClaim, agri: f.agri, notes: f.notes || undefined,
  }), { success: (r: Any) => `Job ${r.ref} created with its document checklist`, invalidate: [['exim-jobs']], onSuccess: (r: Any) => { onClose(); onCreated(r.id); } });
  return (
    <Modal open={open} onClose={onClose} wide title="New EXIM job" footer={<Button onClick={() => create.mutate(undefined)} loading={create.isPending}>Create job</Button>}>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Direction"><Select value={f.direction} onChange={set('direction')}><option value="EXPORT">Export</option><option value="IMPORT">Import</option></Select></Field>
        <Field label="Gateway port"><Select value={f.portCode} onChange={set('portCode')}>{(ref.data?.ports ?? []).map((p: Any) => <option key={p.code} value={p.code}>{p.name} ({p.code})</option>)}</Select></Field>
        <Field label="Incoterm"><Select value={f.incoterm} onChange={set('incoterm')}>{['EXW', 'FCA', 'FOB', 'CFR', 'CIF', 'DAP', 'DDP'].map((x) => <option key={x}>{x}</option>)}</Select></Field>
        <Field label="Shipping line"><Input value={f.shippingLine} onChange={set('shippingLine')} /></Field>
        <Field label="Vessel"><Input value={f.vessel} onChange={set('vessel')} /></Field>
        <Field label="Voyage"><Input value={f.voyage} onChange={set('voyage')} /></Field>
        {f.direction === 'EXPORT' ? <Field label="Booking number"><Input value={f.bookingNo} onChange={set('bookingNo')} /></Field> : <Field label="Bill of lading"><Input value={f.blNo} onChange={set('blNo')} /></Field>}
        <Field label={f.direction === 'EXPORT' ? 'ETD (sets cut-offs)' : 'ETA'}><Input type="datetime-local" value={f.date} onChange={set('date')} /></Field>
        <Field label="Customs broker (CHA)"><Select value={f.chaOrgId} onChange={set('chaOrgId')}><option value="">None yet</option>{(brokers.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</Select></Field>
        <Field label="Commodity" className="sm:col-span-2"><Input value={f.commodity} onChange={set('commodity')} /></Field>
        <Field label="HS code"><Input value={f.hsCode} onChange={(e) => setF({ ...f, hsCode: e.target.value.replace(/\D/g, '').slice(0, 8) })} /></Field>
        <Field label="Invoice value (₹)"><Input inputMode="numeric" value={f.value} onChange={set('value')} /></Field>
        <label className="flex items-center gap-2 self-end pb-2 text-sm"><input type="checkbox" checked={f.ftaClaim} onChange={(e) => setF({ ...f, ftaClaim: e.target.checked })} /> Claiming an FTA preference</label>
        <label className="flex items-center gap-2 self-end pb-2 text-sm"><input type="checkbox" checked={f.agri} onChange={(e) => setF({ ...f, agri: e.target.checked })} /> Plant / agri product</label>
        <Field label="Notes" className="sm:col-span-3"><Textarea rows={2} value={f.notes} onChange={set('notes')} /></Field>
      </div>
    </Modal>
  );
}
