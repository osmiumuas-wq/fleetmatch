// Per-load paperwork checklist: what the rules engine requires for this load, the live status of each paper,
// and one-click generation or upload.

import { useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, CircleDashed, FileDown, FileWarning, Info, ShieldAlert, Upload } from 'lucide-react';
import { api } from '../lib/api';
import { useAuth } from '../lib/auth';
import { useAction } from '../lib/hooks';
import { titleCase } from '../lib/format';
import { Badge, Button, Callout, Card, Field, Input, Loading, Modal, Select, cx } from './ui';

type Any = Record<string, any>;

const STATUS: Record<string, { tone: 'good' | 'warn' | 'bad' | 'neutral' | 'info'; label: string; icon: ReactNode }> = {
  OK: { tone: 'good', label: 'In order', icon: <CheckCircle2 size={12} aria-hidden /> },
  EXPIRING: { tone: 'warn', label: 'Expiring', icon: <AlertTriangle size={12} aria-hidden /> },
  EXPIRED: { tone: 'bad', label: 'Expired', icon: <ShieldAlert size={12} aria-hidden /> },
  BLOCKED: { tone: 'bad', label: 'Blocked', icon: <ShieldAlert size={12} aria-hidden /> },
  MISSING: { tone: 'warn', label: 'Missing', icon: <FileWarning size={12} aria-hidden /> },
  PENDING: { tone: 'neutral', label: 'Pending', icon: <CircleDashed size={12} aria-hidden /> },
  AVAILABLE: { tone: 'info', label: 'Ready to generate', icon: <FileDown size={12} aria-hidden /> },
  NA: { tone: 'neutral', label: 'Not needed', icon: <Info size={12} aria-hidden /> },
};

export function DocStatus({ status, need }: { status: string; need?: string }) {
  const s = STATUS[status] ?? STATUS.PENDING!;
  const tone = status === 'MISSING' && need === 'MANDATORY' ? 'bad' : s.tone;
  return <Badge tone={tone} icon={s.icon}>{s.label}</Badge>;
}

const CATEGORY_ORDER = ['TRIP', 'TAX', 'CARGO', 'PERMIT', 'EXIM', 'VEHICLE', 'DRIVER'];
const CATEGORY_LABEL: Record<string, string> = { TRIP: 'Trip', TAX: 'GST & tax', CARGO: 'Cargo', PERMIT: 'Permits', EXIM: 'Customs & port', VEHICLE: 'Vehicle', DRIVER: 'Driver' };

export function PaperworkPanel({ shipmentId, tripId, compact }: { shipmentId: string; tripId?: string | null; compact?: boolean }) {
  const { me } = useAuth();
  const key = ['paperwork', shipmentId, tripId ?? null];
  const q = useQuery({ queryKey: key, queryFn: () => api.get<Any>(`/api/v1/shipments/${shipmentId}/paperwork${tripId ? `?tripId=${tripId}` : ''}`), refetchInterval: 60_000 });
  const [edit, setEdit] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const file = useRef<HTMLInputElement>(null);
  const upload = useAction(async (f: File) => {
    const up = await api.upload(f, { purpose: 'DOCUMENT', docType: uploading!, entityType: 'shipment', entityId: shipmentId }, f.name);
    return api.post(`/api/v1/shipments/${shipmentId}/paperwork/documents`, { code: uploading, fileId: up.id, tripId: tripId ?? undefined });
  }, { success: 'Document uploaded', invalidate: [key], onSuccess: () => setUploading(null) });
  if (q.isLoading) return <Card title="Paperwork"><Loading /></Card>;
  if (q.isError || !q.data) return null;
  const d = q.data;
  const s = d.summary;
  const items = (d.items as Any[]).filter((i) => !compact || i.need !== 'RECOMMENDED');
  const groups = CATEGORY_ORDER.map((c) => ({ c, rows: items.filter((i) => i.category === c) })).filter((g) => g.rows.length);
  const isShipper = me?.isPlatform || me?.org.type === 'SHIPPER' || me?.org.type === 'BROKER';
  const genUrl = (code: string) => (code === 'LR' || code === 'POD' ? (tripId ? `/api/v1/trips/${tripId}/documents/${code.toLowerCase()}` : null) : `/api/v1/shipments/${shipmentId}/paperwork/generate/${code}${tripId ? `?tripId=${tripId}` : ''}`);
  return (
    <Card
      title="Paperwork"
      subtitle={`${s.ok} of ${s.total} papers in order${s.attention ? ` · ${s.attention} need attention` : ''}`}
      padded={false}
      action={isShipper && <Button size="sm" variant="secondary" onClick={() => setEdit(true)}>Cargo declaration</Button>}
    >
      <div className="flex flex-wrap gap-1.5 px-4 pt-3">
        <Badge>{s.interstate ? 'Interstate' : 'Intrastate'}</Badge>
        {s.hazmat && <Badge tone="serious">Dangerous goods · {s.hazmat}</Badge>}
        {s.odc && <Badge tone="serious">Over-dimensional</Badge>}
        {s.entersDelhi && <Badge tone="warn">Enters Delhi</Badge>}
        {d.context?.exim && <Badge tone="info">EXIM {d.context.exim.direction.toLowerCase()}</Badge>}
      </div>
      {s.blocking.length > 0 && <div className="px-4 pt-3"><Callout tone="bad" title="Papers blocking this load">{(d.items as Any[]).filter((i) => s.blocking.includes(i.code)).map((i) => i.label).join(' · ')}</Callout></div>}
      <div className="divide-y divide-line">
        {groups.map((g) => (
          <div key={g.c} className="px-4 py-3">
            <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-ink-3">{CATEGORY_LABEL[g.c] ?? g.c}</div>
            <ul className="space-y-2.5">
              {g.rows.map((i) => (
                <li key={i.code} className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-sm font-medium">{i.label}{i.need !== 'MANDATORY' && <span className="text-xs font-normal text-ink-3">{i.need.toLowerCase()}</span>}</div>
                    <div className="text-xs text-ink-3">{i.detail ?? i.reason}</div>
                    {i.detail && <div className="text-[11px] text-ink-3/80">{i.reason}</div>}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <DocStatus status={i.status} need={i.need} />
                    {i.generator && i.status !== 'NA' && genUrl(i.code) && <a href={genUrl(i.code)!} target="_blank" rel="noreferrer"><Button size="sm" variant="ghost" icon={<FileDown size={13} />}>PDF</Button></a>}
                    {i.fileId && <a className="text-xs text-brand hover:underline" href={`/api/v1/files/${i.fileId}`} target="_blank" rel="noreferrer">view</a>}
                    {['MISSING', 'EXPIRED', 'EXPIRING', 'AVAILABLE', 'NA'].includes(i.status) && !['VEHICLE', 'DRIVER', 'EXIM'].includes(i.category) && (
                      <Button size="sm" variant="ghost" icon={<Upload size={13} />} onClick={() => { setUploading(i.code); file.current?.click(); }} loading={upload.isPending && uploading === i.code}>Upload</Button>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
      <input ref={file} type="file" accept="application/pdf,image/*" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) upload.mutate(f); e.target.value = ''; }} />
      {isShipper && <DeclarationModal open={edit} onClose={() => setEdit(false)} shipmentId={shipmentId} profile={d.profile} hazmat={d.context?.hazmatClass} invalidate={key} />}
    </Card>
  );
}

function DeclarationModal({ open, onClose, shipmentId, profile, hazmat, invalidate }: { open: boolean; onClose: () => void; shipmentId: string; profile: Any; hazmat: string | null; invalidate: unknown[] }) {
  const jobs = useQuery({ queryKey: ['exim-jobs'], queryFn: () => api.get<Any[]>('/api/v1/exim/jobs'), enabled: open });
  const [f, setF] = useState(() => ({
    supplyType: profile?.supply_type ?? 'SALE', invoiceNo: profile?.invoice_no ?? '', invoiceDate: profile?.invoice_date ? String(profile.invoice_date).slice(0, 10) : '',
    lengthM: profile?.dims?.lengthM ?? '', widthM: profile?.dims?.widthM ?? '', heightM: profile?.dims?.heightM ?? '', unNumber: profile?.un_number ?? '', multi: !!profile?.multi_consignment, eximJobId: profile?.exim_job_id ?? '',
  }));
  const num = (v: unknown) => (v === '' || v === null || v === undefined ? undefined : Number(v));
  const save = useAction(() => api.put(`/api/v1/shipments/${shipmentId}/paperwork`, {
    supplyType: f.supplyType, invoiceNo: f.invoiceNo || null, invoiceDate: f.invoiceDate || null, multiConsignment: f.multi, unNumber: f.unNumber || null, eximJobId: f.eximJobId || null,
    dims: f.lengthM === '' && f.widthM === '' && f.heightM === '' ? null : { lengthM: num(f.lengthM), widthM: num(f.widthM), heightM: num(f.heightM) },
  }), { success: 'Cargo declaration saved — checklist updated', invalidate: [invalidate as never], onSuccess: onClose });
  return (
    <Modal open={open} onClose={onClose} wide title="Cargo declaration" footer={<Button onClick={() => save.mutate(undefined)} loading={save.isPending}>Save</Button>}>
      <p className="mb-3 text-sm text-ink-2">These answers decide which papers the load needs. Change them and the checklist recalculates.</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Why are the goods moving?"><Select value={f.supplyType} onChange={(e) => setF({ ...f, supplyType: e.target.value })}>{['SALE', 'STOCK_TRANSFER', 'JOB_WORK', 'SALES_RETURN', 'EXHIBITION', 'APPROVAL'].map((x) => <option key={x} value={x}>{titleCase(x)}</option>)}</Select></Field>
        <Field label="Several consignments on one truck?"><Select value={f.multi ? 'yes' : 'no'} onChange={(e) => setF({ ...f, multi: e.target.value === 'yes' })}><option value="no">No</option><option value="yes">Yes — consolidated e-way bill</option></Select></Field>
        {f.supplyType === 'SALE' && <><Field label="Invoice number"><Input value={f.invoiceNo} onChange={(e) => setF({ ...f, invoiceNo: e.target.value })} /></Field><Field label="Invoice date"><Input type="date" value={f.invoiceDate} onChange={(e) => setF({ ...f, invoiceDate: e.target.value })} /></Field></>}
        <Field label="Length (m)" hint="Leave blank for normal cargo"><Input inputMode="decimal" value={f.lengthM} onChange={(e) => setF({ ...f, lengthM: e.target.value })} /></Field>
        <Field label="Width (m)"><Input inputMode="decimal" value={f.widthM} onChange={(e) => setF({ ...f, widthM: e.target.value })} /></Field>
        <Field label="Height (m)"><Input inputMode="decimal" value={f.heightM} onChange={(e) => setF({ ...f, heightM: e.target.value })} /></Field>
        {hazmat && <Field label="UN number" hint="Four digits from the SDS"><Input value={f.unNumber} maxLength={4} onChange={(e) => setF({ ...f, unNumber: e.target.value.replace(/\D/g, '') })} /></Field>}
        <Field label="Linked EXIM job" className={cx(hazmat ? '' : 'sm:col-span-2')}><Select value={f.eximJobId} onChange={(e) => setF({ ...f, eximJobId: e.target.value })}><option value="">None (domestic)</option>{(jobs.data ?? []).filter((j) => !j.isCha).map((j) => <option key={j.id} value={j.id}>{j.ref} · {j.direction.toLowerCase()} · {j.port?.name}</option>)}</Select></Field>
      </div>
    </Modal>
  );
}
