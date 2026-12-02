import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { BookOpen, CheckCircle2, ExternalLink, FileWarning, Files, Scale } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction, useBase } from '../../lib/hooks';
import { dateOnly, titleCase } from '../../lib/format';
import { Badge, Button, Card, Empty, Field, Grid, Input, Loading, Modal, Page, Select, Stat, StatePill, Table, Tabs, Textarea } from '../../components/ui';
import { DocStatus } from '../../components/paperwork';

type Any = Record<string, any>;

export default function PaperworkHub() {
  const [tab, setTab] = useState('loads');
  return (
    <Page title="Paperwork" subtitle="Every paper each load needs — worked out from the cargo, route, vehicle and trade lane — with its live status, generators and the rules behind it.">
      <Tabs value={tab} onChange={setTab} tabs={[{ value: 'loads', label: 'Live loads' }, { value: 'library', label: 'Document library' }, { value: 'rules', label: 'Rule changes' }]} />
      {tab === 'loads' && <Loads />}
      {tab === 'library' && <Library />}
      {tab === 'rules' && <RegulatoryFeed />}
    </Page>
  );
}

function Loads() {
  const nav = useNavigate();
  const base = useBase();
  const q = useQuery({ queryKey: ['paperwork-loads'], queryFn: () => api.get<Any[]>('/api/v1/paperwork/loads'), refetchInterval: 60_000 });
  if (q.isLoading) return <Loading label="Checking papers on every live load…" />;
  const rows = q.data ?? [];
  const blocked = rows.filter((r) => r.summary.blocking.length);
  const attention = rows.filter((r) => r.attention.length);
  return (
    <>
      <Grid cols={3}>
        <Stat label="Live loads checked" value={rows.length} icon={<Files size={16} />} />
        <Stat label="Need attention" value={attention.length} icon={<FileWarning size={16} />} tone={attention.length ? 'warn' : 'good'} />
        <Stat label="Blocked by papers" value={blocked.length} icon={<Scale size={16} />} tone={blocked.length ? 'bad' : 'good'} />
      </Grid>
      <Card className="mt-4" padded={false}>
        <Table rows={rows} onRowClick={(r) => nav(r.trip_id ? `${base}/trips/${r.trip_id}` : `${base}/shipments/${r.shipment_id}`)} empty={<Empty icon={<CheckCircle2 />} title="No live loads" />} columns={[
          { key: 'r', header: 'Load', render: (r: Any) => <div><div className="font-medium">{r.trip_ref ?? r.ref}</div><div className="text-xs text-ink-3">{r.lane}</div></div> },
          { key: 's', header: 'Status', render: (r: Any) => <StatePill state={r.state ?? r.status} /> },
          { key: 'p', header: 'Papers in order', render: (r: Any) => <span className="tabular">{r.summary.ok}/{r.summary.total}</span> },
          { key: 't', header: 'Traits', render: (r: Any) => <span className="flex flex-wrap gap-1">{r.summary.hazmat && <Badge tone="serious">DG</Badge>}{r.summary.odc && <Badge tone="serious">ODC</Badge>}{r.summary.entersDelhi && <Badge tone="warn">Delhi</Badge>}{r.summary.interstate && <Badge>Interstate</Badge>}</span> },
          { key: 'a', header: 'Needs attention', render: (r: Any) => (r.attention.length ? <span className="flex flex-wrap gap-1">{(r.attention as Any[]).slice(0, 4).map((a) => <span key={a.code} className="inline-flex items-center gap-1 text-xs"><DocStatus status={a.status} need="MANDATORY" /> {a.label.split('(')[0]}</span>)}</span> : <Badge tone="good">All set</Badge>) },
        ]} />
      </Card>
    </>
  );
}

function Library() {
  const q = useQuery({ queryKey: ['paperwork-ref'], queryFn: () => api.get<Any>('/api/v1/paperwork/reference'), staleTime: Infinity });
  const [cat, setCat] = useState('ALL');
  const [s, setS] = useState('');
  const docs = useMemo(() => ((q.data?.documents ?? []) as Any[]).filter((d) => (cat === 'ALL' || d.category === cat) && (!s || `${d.label} ${d.basis} ${d.authority}`.toLowerCase().includes(s.toLowerCase()))), [q.data, cat, s]);
  if (q.isLoading) return <Loading />;
  return (
    <Card padded={false} title={`${(q.data?.documents ?? []).length} documents FleetMatch understands`} action={<div className="flex gap-2"><Select className="w-40" value={cat} onChange={(e) => setCat(e.target.value)}>{['ALL', 'TRIP', 'TAX', 'VEHICLE', 'DRIVER', 'CARGO', 'PERMIT', 'EXIM'].map((c) => <option key={c} value={c}>{titleCase(c)}</option>)}</Select><Input className="w-48" placeholder="Search" value={s} onChange={(e) => setS(e.target.value)} /></div>}>
      <Table rows={docs} columns={[
        { key: 'l', header: 'Document', render: (d: Any) => <div><div className="font-medium">{d.label}</div><div className="text-xs text-ink-3">{titleCase(d.category)}</div></div> },
        { key: 'a', header: 'Issued by', render: (d: Any) => <span className="text-xs">{d.authority}</span> },
        { key: 'b', header: 'Legal basis', render: (d: Any) => <span className="text-xs text-ink-2">{d.basis}</span> },
        { key: 's', header: 'FleetMatch', render: (d: Any) => <Badge tone={d.generator ? 'info' : d.source === 'REGISTRY' ? 'good' : 'neutral'}>{d.generator ? 'Generates it' : d.source === 'REGISTRY' ? 'Verifies with registry' : d.source === 'GOVT_PORTAL' ? 'Tracks portal status' : 'Stores upload'}</Badge> },
      ]} />
    </Card>
  );
}

export function RegulatoryFeed() {
  const { can } = useAuth();
  const q = useQuery({ queryKey: ['regulatory'], queryFn: () => api.get<Any[]>('/api/v1/regulatory') });
  const [edit, setEdit] = useState<Any | null>(null);
  const editor = can('ops:admin') || can('ops:compliance');
  if (q.isLoading) return <Loading />;
  const tone = (s: string) => (s === 'IN_FORCE' ? 'good' : s === 'ON_HOLD' || s === 'WITHDRAWN' ? 'neutral' : 'warn') as 'good' | 'neutral' | 'warn';
  return (
    <Card padded={false} title="Regulatory intelligence" subtitle="Rule changes that touch road freight and EXIM, what they mean for you, and what FleetMatch already does about them" action={editor && <Button size="sm" onClick={() => setEdit({})}>Add update</Button>}>
      {!(q.data ?? []).length ? <Empty icon={<BookOpen />} title="No updates yet" /> : (
        <ul className="divide-y divide-line">
          {(q.data ?? []).map((r) => (
            <li key={r.id} className="px-4 py-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{r.title}</span>
                <Badge tone={tone(r.status)}>{titleCase(r.status)}</Badge>
                {r.effective_from && <span className="text-xs text-ink-3">effective {dateOnly(r.effective_from)}</span>}
                {(r.areas as string[]).map((a) => <Badge key={a}>{titleCase(a)}</Badge>)}
              </div>
              <div className="mt-1 text-sm text-ink-2">{r.summary}</div>
              <div className="mt-1 grid gap-1 text-xs sm:grid-cols-2"><div><span className="font-medium text-ink-2">Impact:</span> {r.impact}</div>{r.platform_action && <div><span className="font-medium text-ink-2">FleetMatch:</span> {r.platform_action}</div>}</div>
              <div className="mt-1 flex flex-wrap items-center gap-3 text-xs text-ink-3">
                <span>{r.authority}</span>{r.verified_at && <span>checked {dateOnly(r.verified_at)}</span>}
                {r.source_url && <a className="inline-flex items-center gap-1 text-brand hover:underline" href={r.source_url} target="_blank" rel="noreferrer">source <ExternalLink size={11} /></a>}
                {editor && <button className="text-brand hover:underline" onClick={() => setEdit(r)}>edit</button>}
              </div>
            </li>
          ))}
        </ul>
      )}
      <RegEditor item={edit} onClose={() => setEdit(null)} />
    </Card>
  );
}

function RegEditor({ item, onClose }: { item: Any | null; onClose: () => void }) {
  const [f, setF] = useState<Any>({});
  const open = !!item;
  const cur = { code: '', title: '', authority: '', areas: '', status: 'ANNOUNCED', effectiveFrom: '', summary: '', impact: '', platformAction: '', sourceUrl: '', ...(item?.id ? { code: item.code, title: item.title, authority: item.authority, areas: (item.areas ?? []).join(', '), status: item.status, effectiveFrom: item.effective_from ? String(item.effective_from).slice(0, 10) : '', summary: item.summary, impact: item.impact, platformAction: item.platform_action ?? '', sourceUrl: item.source_url ?? '' } : {}), ...f };
  const save = useAction(() => api.put('/api/v1/regulatory', { ...cur, areas: String(cur.areas).split(',').map((s: string) => s.trim().toUpperCase()).filter(Boolean), effectiveFrom: cur.effectiveFrom || null, platformAction: cur.platformAction || undefined, sourceUrl: cur.sourceUrl || undefined }), { success: 'Register updated', invalidate: [['regulatory']], onSuccess: () => { setF({}); onClose(); } });
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  return (
    <Modal open={open} onClose={() => { setF({}); onClose(); }} wide title={item?.id ? 'Edit regulatory update' : 'Add regulatory update'} footer={<Button onClick={() => save.mutate(undefined)} loading={save.isPending}>Save</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Code"><Input value={cur.code} onChange={set('code')} disabled={!!item?.id} placeholder="EWB-NEW-RULE" /></Field>
        <Field label="Status"><Select value={cur.status} onChange={set('status')}>{['PROPOSED', 'ANNOUNCED', 'IN_FORCE', 'ON_HOLD', 'WITHDRAWN'].map((s) => <option key={s} value={s}>{titleCase(s)}</option>)}</Select></Field>
        <Field label="Title" className="sm:col-span-2"><Input value={cur.title} onChange={set('title')} /></Field>
        <Field label="Authority"><Input value={cur.authority} onChange={set('authority')} /></Field>
        <Field label="Effective from"><Input type="date" value={cur.effectiveFrom} onChange={set('effectiveFrom')} /></Field>
        <Field label="Areas (comma separated)" className="sm:col-span-2"><Input value={cur.areas} onChange={set('areas')} placeholder="EWAY_BILL, TOLLS" /></Field>
        <Field label="Summary" className="sm:col-span-2"><Textarea rows={2} value={cur.summary} onChange={set('summary')} /></Field>
        <Field label="Impact on customers" className="sm:col-span-2"><Textarea rows={2} value={cur.impact} onChange={set('impact')} /></Field>
        <Field label="What FleetMatch does" className="sm:col-span-2"><Input value={cur.platformAction} onChange={set('platformAction')} /></Field>
        <Field label="Official source URL" className="sm:col-span-2"><Input value={cur.sourceUrl} onChange={set('sourceUrl')} /></Field>
      </div>
    </Modal>
  );
}
