import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, CheckCircle2, Circle, Clock, FileDown, Plus, RefreshCw, Scale } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction, useBase } from '../../lib/hooks';
import { dateTime, milestoneLabel, money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Countdown, Empty, Field, Input, KeyVal, Loading, Modal, Page, Select, Table, cx } from '../../components/ui';
import { DocStatus } from '../../components/paperwork';

type Any = Record<string, any>;

const DOC_TONE: Record<string, string> = { CLEARED: 'OK', ISSUED: 'OK', SUBMITTED: 'OK', DUTY_PAID: 'OK', ASSESSED: 'PENDING', FILED: 'PENDING', DRAFT: 'PENDING', PENDING: 'MISSING', QUERY: 'BLOCKED', REJECTED: 'BLOCKED' };
const DOC_LABEL: Record<string, string> = { IEC: 'Importer-exporter code', COMMERCIAL_INVOICE: 'Commercial invoice', SHIPPING_BILL: 'Shipping bill → LEO', BILL_OF_ENTRY: 'Bill of entry → OOC', DUTY_CHALLAN: 'Duty payment', BILL_OF_LADING: 'Bill of lading', DELIVERY_ORDER: 'Delivery order', VGM: 'VGM declaration', GATE_IN_FORM13: 'Gate-in (Form 13)', EIR: 'Equipment interchange receipt', CERT_OF_ORIGIN: 'Certificate of origin', SHIPPING_INSTRUCTION: 'Shipping instruction', PHYTOSANITARY: 'Phytosanitary certificate', PACKING_LIST: 'Packing list', WEIGHMENT_SLIP: 'Weighbridge slip' };

export default function EximDetail() {
  const { id } = useParams();
  const base = useBase();
  const { me } = useAuth();
  const key = ['exim-job', id];
  const q = useQuery({ queryKey: key, queryFn: () => api.get<Any>(`/api/v1/exim/jobs/${id}`), refetchInterval: 60_000 });
  const sync = useAction(() => api.post<Any>(`/api/v1/exim/jobs/${id}/sync`), { success: (r: Any) => `Synced · ${r.events} new milestone(s)${!r.ldb ? ' · LDB unavailable' : ''}${!r.customs ? ' · ICEGATE unavailable' : ''}`, invalidate: [key, ['exim-jobs']] });
  const [addBox, setAddBox] = useState(false);
  const [vgm, setVgm] = useState<Any | null>(null);
  const [event, setEvent] = useState(false);
  const [doc, setDoc] = useState<Any | null>(null);
  if (q.isLoading) return <Loading />;
  const j = q.data!;
  const isCha = me?.org.id === j.cha_org_id;
  const milestones: string[] = j.direction === 'EXPORT' ? ['EMPTY_PICKUP', 'STUFFED', 'GATE_IN_PORT', 'LEO', 'LOADED_ON_VESSEL', 'SAILED'] : ['VESSEL_ARRIVED', 'DISCHARGED', 'BE_FILED', 'OOC', 'DO_ISSUED', 'GATE_OUT_PORT', 'DELIVERED', 'EMPTY_RETURNED'];
  const reached = new Set((j.events as Any[]).map((e) => e.event));
  const query = (j.documents as Any[]).find((d) => d.status === 'QUERY');
  return (
    <Page
      back={<Link to={`${base}/exim`} className="mb-3 inline-flex items-center gap-1 text-sm text-ink-3 hover:text-ink"><ArrowLeft size={15} /> EXIM jobs</Link>}
      title={<span className="flex flex-wrap items-center gap-2">{j.ref} <Badge tone="info">{titleCase(j.direction)}</Badge><Badge>{titleCase(j.status)}</Badge></span>}
      subtitle={`${j.port?.name ?? j.port_code} · ${j.shipping_line ?? '—'} · ${j.vessel ?? 'vessel TBC'} ${j.voyage ?? ''} · ${j.commodity ?? ''}`}
      actions={<><Button variant="secondary" icon={<RefreshCw size={15} />} onClick={() => sync.mutate(undefined)} loading={sync.isPending}>Sync ICEGATE & LDB</Button><Button icon={<Plus size={15} />} onClick={() => setEvent(true)}>Add milestone</Button></>}
    >
      {query && <div className="mb-4"><Callout tone="bad" title={`Customs query on the ${DOC_LABEL[query.doc_type] ?? query.doc_type}`}>{query.authority_ref ?? 'The assessing officer raised a query'}. Reply on ICEGATE, then update the document status here.</Callout></div>}
      <Card title="Progress" className="mb-4">
        <ol className="flex flex-wrap gap-x-1 gap-y-3">
          {milestones.map((m, i) => (
            <li key={m} className="flex items-center gap-1 text-xs">
              {reached.has(m) ? <CheckCircle2 size={16} className="text-good" aria-hidden /> : <Circle size={16} className="text-slate-300" aria-hidden />}
              <span className={reached.has(m) ? 'font-medium text-ink' : 'text-ink-3'}>{milestoneLabel(m)}</span>
              {i < milestones.length - 1 && <span className="mx-1 h-px w-5 bg-slate-300" aria-hidden />}
            </li>
          ))}
        </ol>
      </Card>
      <div className="grid gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          <Card title="Containers" padded={false} action={<Button size="sm" variant="secondary" icon={<Plus size={14} />} onClick={() => setAddBox(true)}>Add container</Button>}>
            <Table rows={j.containers} empty={<Empty title="No containers yet" body="Add the container number from the booking or the delivery order." />} columns={[
              { key: 'n', header: 'Container', render: (c: Any) => <div><div className="font-mono font-medium">{c.container_no}</div><div className="text-xs text-ink-3">{c.iso_type} · {c.size} ft{c.seal_line ? ` · seal ${c.seal_line}` : ''}{c.rfid_eseal ? ` · e-seal ${c.rfid_eseal}` : ''}</div></div> },
              { key: 'l', header: 'Last milestone', render: (c: Any) => (c.last_event ? <div className="text-xs"><div>{milestoneLabel(c.last_event)}</div><div className="text-ink-3">{dateTime(c.last_event_at)}{c.last_location ? ` · ${c.last_location}` : ''}</div></div> : '—') },
              { key: 'v', header: 'VGM', render: (c: Any) => (c.vgm_kg ? <div className="text-xs"><div className="font-medium">{Number(c.vgm_kg).toLocaleString('en-IN')} kg</div><div className="text-ink-3">method {c.vgm_method}</div></div> : j.direction === 'EXPORT' ? <Button size="sm" variant="secondary" icon={<Scale size={13} />} onClick={() => setVgm(c)}>Declare</Button> : '—') },
              { key: 'dm', header: 'Demurrage', render: (c: Any) => <Clock3 clk={c.clocks.demurrage} /> },
              { key: 'dt', header: 'Detention', render: (c: Any) => <Clock3 clk={c.clocks.detention} /> },
              { key: 'p', header: 'Papers', render: (c: Any) => <span className="flex gap-1">{c.vgm_kg && <a href={`/api/v1/exim/containers/${c.id}/documents/VGM`} target="_blank" rel="noreferrer"><Button size="sm" variant="ghost" icon={<FileDown size={13} />}>VGM</Button></a>}<a href={`/api/v1/exim/containers/${c.id}/documents/EIR`} target="_blank" rel="noreferrer"><Button size="sm" variant="ghost" icon={<FileDown size={13} />}>EIR</Button></a></span> },
            ]} />
          </Card>
          <Card title="Documents" padded={false} subtitle="Filed by you or your customs broker; customs status updates automatically from ICEGATE">
            <Table rows={j.documents} columns={[
              { key: 'd', header: 'Document', render: (d: Any) => <div className="font-medium">{DOC_LABEL[d.doc_type] ?? titleCase(d.doc_type)}</div> },
              { key: 'n', header: 'Number', render: (d: Any) => <span className="font-mono text-xs">{d.number ?? '—'}</span> },
              { key: 'a', header: 'Authority reference', render: (d: Any) => <span className="text-xs">{d.authority_ref ?? '—'}{d.authority_at ? ` · ${dateTime(d.authority_at)}` : ''}</span> },
              { key: 's', header: 'Status', render: (d: Any) => <span className="flex items-center gap-1.5"><DocStatus status={DOC_TONE[d.status] ?? 'PENDING'} need="MANDATORY" /><span className="text-xs text-ink-3">{titleCase(d.status)}</span></span> },
              { key: 'x', header: '', align: 'right', render: (d: Any) => <Button size="sm" variant="ghost" onClick={() => setDoc(d)}>Update</Button> },
            ]} />
          </Card>
        </div>
        <div className="space-y-4">
          <Card title="Booking">
            <KeyVal cols={1} items={[[j.direction === 'EXPORT' ? 'ETD' : 'ETA', dateTime(j.direction === 'EXPORT' ? j.etd : j.eta)], ['Booking / BL', j.booking_no ?? j.bl_no ?? '—'], ['Incoterm', j.incoterm ?? '—'], ['HS code', j.hs_code ?? '—'], ['Value', money(j.cargo_value_minor)], ['Exporter / importer', j.owner?.name ?? '—'], ['Customs broker', j.cha?.name ?? 'Not assigned'], ['Your role', isCha ? 'Customs broker' : me?.isPlatform ? 'Platform' : 'Exporter / importer']]} />
          </Card>
          {j.cutoffs.length > 0 && (
            <Card title="Cut-offs" padded={false}>
              <ul className="divide-y divide-line">
                {(j.cutoffs as Any[]).sort((a, b) => a.at.localeCompare(b.at)).map((c) => (
                  <li key={c.key} className="flex items-center justify-between gap-2 px-4 py-2.5 text-sm">
                    <div><div className="font-medium">{titleCase(c.key.replace('Cutoff', ''))} cut-off</div><div className="text-xs text-ink-3">{dateTime(c.at)} · needs {DOC_LABEL[c.doc] ?? c.doc}</div></div>
                    {c.done ? <Badge tone="good">done</Badge> : c.overdue ? <Badge tone="bad">missed</Badge> : <Badge tone="warn"><Countdown to={c.at} /></Badge>}
                  </li>
                ))}
              </ul>
            </Card>
          )}
          <Card title="Timeline" padded={false}>
            <ul className="max-h-[420px] divide-y divide-line overflow-y-auto">
              {[...(j.events as Any[])].reverse().map((e) => (
                <li key={e.id} className="px-4 py-2 text-sm">
                  <div className="flex items-center justify-between gap-2"><span className="font-medium">{milestoneLabel(e.event)}</span><Badge tone={e.source === 'MANUAL' ? 'neutral' : 'info'}>{e.source.toLowerCase()}</Badge></div>
                  <div className="text-xs text-ink-3">{dateTime(e.at)}{e.location ? ` · ${e.location}` : ''}{e.ref ? ` · ${e.ref}` : ''}{e.container_id ? ` · ${(j.containers as Any[]).find((c) => c.id === e.container_id)?.container_no ?? ''}` : ''}</div>
                </li>
              ))}
              {!j.events.length && <li className="px-4 py-6 text-center text-sm text-ink-3">No milestones yet</li>}
            </ul>
          </Card>
        </div>
      </div>
      <AddContainer jobId={j.id} open={addBox} onClose={() => setAddBox(false)} invalidate={key} />
      <VgmModal container={vgm} onClose={() => setVgm(null)} invalidate={key} />
      <EventModal job={j} open={event} onClose={() => setEvent(false)} invalidate={key} />
      <DocModal jobId={j.id} doc={doc} onClose={() => setDoc(null)} invalidate={key} />
    </Page>
  );
}

function Clock3({ clk }: { clk: Any }) {
  if (!clk.startedAt) return <span className="text-xs text-ink-3">not started</span>;
  const over = clk.chargeableDays > 0;
  return (
    <div className="text-xs">
      <div className={cx('font-medium', over ? 'text-critical' : clk.running ? 'text-ink' : 'text-ink-3')}>{over ? money(clk.amountMinor) : 'Free time'}{clk.running ? '' : ' · stopped'}</div>
      <div className="text-ink-3">day {clk.days} of {clk.freeDays} free{clk.running && !over && clk.freeUntil ? <> · ends <Countdown to={clk.freeUntil} /></> : ''}</div>
    </div>
  );
}

function AddContainer({ jobId, open, onClose, invalidate }: { jobId: string; open: boolean; onClose: () => void; invalidate: unknown[] }) {
  const ref = useQuery({ queryKey: ['paperwork-ref'], queryFn: () => api.get<Any>('/api/v1/paperwork/reference'), staleTime: Infinity, enabled: open });
  const [f, setF] = useState({ containerNo: '', isoType: '45G1', sealLine: '', sealCustoms: '', rfidEseal: '' });
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const add = useAction(() => api.post(`/api/v1/exim/jobs/${jobId}/containers`, { containerNo: f.containerNo, isoType: f.isoType, sealLine: f.sealLine || undefined, sealCustoms: f.sealCustoms || undefined, rfidEseal: f.rfidEseal || undefined }), { success: 'Container added', invalidate: [invalidate as never], onSuccess: () => { setF({ containerNo: '', isoType: '45G1', sealLine: '', sealCustoms: '', rfidEseal: '' }); onClose(); } });
  return (
    <Modal open={open} onClose={onClose} title="Add container" footer={<Button onClick={() => add.mutate(undefined)} disabled={f.containerNo.replace(/\s/g, '').length < 11} loading={add.isPending}>Add</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Container number" hint="4 letters + 7 digits; the last digit is checked (ISO 6346)"><Input className="font-mono uppercase" value={f.containerNo} onChange={(e) => setF({ ...f, containerNo: e.target.value.toUpperCase() })} maxLength={13} /></Field>
        <Field label="Type"><Select value={f.isoType} onChange={set('isoType')}>{(ref.data?.containerTypes ?? []).map((c: Any) => <option key={c.code} value={c.code}>{c.label} ({c.code})</option>)}</Select></Field>
        <Field label="Line seal"><Input value={f.sealLine} onChange={set('sealLine')} /></Field>
        <Field label="Customs seal"><Input value={f.sealCustoms} onChange={set('sealCustoms')} /></Field>
        <Field label="RFID e-seal (self-sealing)" className="sm:col-span-2"><Input value={f.rfidEseal} onChange={set('rfidEseal')} /></Field>
      </div>
    </Modal>
  );
}

function VgmModal({ container, onClose, invalidate }: { container: Any | null; onClose: () => void; invalidate: unknown[] }) {
  const { me } = useAuth();
  const [f, setF] = useState({ method: '1', grossKg: '', cargoKg: '', slipNo: '', signatory: me?.user.name ?? '' });
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = useAction(() => api.post<Any>(`/api/v1/exim/containers/${container!.id}/vgm`, { method: Number(f.method), grossKg: f.grossKg ? Number(f.grossKg) : undefined, cargoKg: f.cargoKg ? Number(f.cargoKg) : undefined, slipNo: f.slipNo || undefined, signatory: f.signatory }), { success: (r: Any) => `VGM ${r.vgmKg.toLocaleString('en-IN')} kg declared`, invalidate: [invalidate as never], onSuccess: onClose });
  return (
    <Modal open={!!container} onClose={onClose} title={`Declare VGM · ${container?.container_no ?? ''}`} footer={<Button onClick={() => save.mutate(undefined)} loading={save.isPending}>Declare VGM</Button>}>
      <Field label="Method"><Select value={f.method} onChange={set('method')}><option value="1">Method 1 — weigh the packed container</option><option value="2">Method 2 — cargo + packing + container tare</option></Select></Field>
      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        {f.method === '1' ? <><Field label="Gross weight from weighbridge (kg)"><Input inputMode="numeric" value={f.grossKg} onChange={set('grossKg')} /></Field><Field label="Weighbridge slip number"><Input value={f.slipNo} onChange={set('slipNo')} /></Field></> : <Field label="Cargo + packing + securing (kg)" hint={`Container tare ${container?.tare_kg ?? '—'} kg is added`} className="sm:col-span-2"><Input inputMode="numeric" value={f.cargoKg} onChange={set('cargoKg')} /></Field>}
        <Field label="Authorised signatory" className="sm:col-span-2"><Input value={f.signatory} onChange={set('signatory')} /></Field>
      </div>
    </Modal>
  );
}

function EventModal({ job, open, onClose, invalidate }: { job: Any; open: boolean; onClose: () => void; invalidate: unknown[] }) {
  const [f, setF] = useState({ event: '', containerId: '', at: '', location: '', ref: '' });
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const save = useAction(() => api.post(`/api/v1/exim/jobs/${job.id}/events`, { event: f.event, containerId: f.containerId || null, at: f.at ? new Date(f.at).toISOString() : undefined, location: f.location || undefined, ref: f.ref || undefined }), { success: 'Milestone recorded', invalidate: [invalidate as never, ['exim-jobs']], onSuccess: () => { setF({ event: '', containerId: '', at: '', location: '', ref: '' }); onClose(); } });
  return (
    <Modal open={open} onClose={onClose} title="Add milestone" footer={<Button onClick={() => save.mutate(undefined)} disabled={!f.event} loading={save.isPending}>Record</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Milestone"><Select value={f.event} onChange={set('event')}><option value="">Choose…</option>{(job.allowedEvents as string[]).map((e) => <option key={e} value={e}>{milestoneLabel(e)}</option>)}</Select></Field>
        <Field label="Container"><Select value={f.containerId} onChange={set('containerId')}><option value="">All containers</option>{(job.containers as Any[]).map((c) => <option key={c.id} value={c.id}>{c.container_no}</option>)}</Select></Field>
        <Field label="When" hint="Leave blank for now"><Input type="datetime-local" value={f.at} onChange={set('at')} /></Field>
        <Field label="Location"><Input value={f.location} onChange={set('location')} /></Field>
        <Field label="Reference (LEO / OOC / DO / FNR / EIR no.)" className="sm:col-span-2"><Input value={f.ref} onChange={set('ref')} /></Field>
      </div>
    </Modal>
  );
}

function DocModal({ jobId, doc, onClose, invalidate }: { jobId: string; doc: Any | null; onClose: () => void; invalidate: unknown[] }) {
  const [f, setF] = useState<Any>({});
  const cur = { number: doc?.number ?? '', docDate: doc?.doc_date ? String(doc.doc_date).slice(0, 10) : '', status: doc?.status ?? 'PENDING', authorityRef: doc?.authority_ref ?? '', ...f };
  const [file, setFile] = useState<File | null>(null);
  const save = useAction(async () => {
    const up = file ? await api.upload(file, { purpose: 'DOCUMENT', docType: doc!.doc_type, entityType: 'exim_job', entityId: jobId }, file.name) : null;
    return api.put(`/api/v1/exim/jobs/${jobId}/documents`, { docType: doc!.doc_type, containerId: doc!.container_id ?? null, number: cur.number || undefined, docDate: cur.docDate || undefined, status: cur.status, authorityRef: cur.authorityRef || undefined, fileId: up?.id });
  }, { success: 'Document updated', invalidate: [invalidate as never, ['exim-jobs']], onSuccess: () => { setF({}); setFile(null); onClose(); } });
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <Modal open={!!doc} onClose={() => { setF({}); onClose(); }} title={DOC_LABEL[doc?.doc_type] ?? titleCase(doc?.doc_type)} footer={<Button onClick={() => save.mutate(undefined)} loading={save.isPending}>Save</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Number"><Input value={cur.number} onChange={set('number')} /></Field>
        <Field label="Date"><Input type="date" value={cur.docDate} onChange={set('docDate')} /></Field>
        <Field label="Status"><Select value={cur.status} onChange={set('status')}>{['PENDING', 'DRAFT', 'SUBMITTED', 'FILED', 'ASSESSED', 'DUTY_PAID', 'CLEARED', 'ISSUED', 'QUERY', 'REJECTED'].map((s) => <option key={s} value={s}>{titleCase(s)}</option>)}</Select></Field>
        <Field label="Authority reference"><Input value={cur.authorityRef} onChange={set('authorityRef')} placeholder="LEO / OOC / DO number" /></Field>
        <Field label="Attach file" className="sm:col-span-2"><Input type="file" accept="application/pdf,image/*" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></Field>
      </div>
      {doc?.file_id && <a className="mt-3 inline-block text-sm text-brand hover:underline" href={`/api/v1/files/${doc.file_id}`} target="_blank" rel="noreferrer">View current file</a>}
    </Modal>
  );
}
