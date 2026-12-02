import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { CalendarClock, CheckCircle2, ClipboardCheck, RefreshCw, ShieldAlert } from 'lucide-react';
import { api } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { ago, dateOnly, dateTime, titleCase } from '../../lib/format';
import { Badge, Button, Card, Empty, Field, Grid, Loading, Modal, Page, Stat, StatePill, Table, Tabs, Textarea } from '../../components/ui';

type Any = Record<string, any>;

export default function ComplianceDesk() {
  const nav = useNavigate();
  const [tab, setTab] = useState('pending');
  const [review, setReview] = useState<Any | null>(null);
  const q = useQuery({ queryKey: ['ops-compliance'], queryFn: () => api.get<Any>('/api/v1/ops/compliance'), refetchInterval: 30_000 });
  const scan = useAction(() => api.post<Any>('/api/v1/ops/compliance/scan'), { success: (r: Any) => `Scan done · ${r.expired} expired, ${r.warned} warned`, invalidate: [['ops-compliance']] });
  if (q.isLoading) return <Loading />;
  const d = q.data!;
  const failures = (d.checks as Any[]).filter((c) => c.outcome !== 'PASS' && c.outcome !== 'OK').reduce((s, c) => s + c.n, 0);
  return (
    <Page title="Compliance desk" subtitle="Document review, expiring credentials and trips held at the gate. A trip without a valid clearance and e-way bill never leaves (P3)." actions={<Button variant="secondary" icon={<RefreshCw size={15} />} onClick={() => scan.mutate(undefined)} loading={scan.isPending}>Run expiry scan</Button>}>
      <Grid cols={4}>
        <Stat label="Documents to review" value={d.pending.length} icon={<ClipboardCheck size={16} />} tone={d.pending.length ? 'brand' : 'neutral'} />
        <Stat label="Expiring in 30 days" value={d.expiring.length} icon={<CalendarClock size={16} />} tone={d.expiring.length ? 'warn' : 'neutral'} />
        <Stat label="Trips on hold" value={d.holds.length} icon={<ShieldAlert size={16} />} tone={d.holds.length ? 'bad' : 'good'} />
        <Stat label="Registry checks failing (24 h)" value={failures} icon={<CheckCircle2 size={16} />} tone={failures ? 'warn' : 'good'} />
      </Grid>
      <div className="mt-4">
        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'pending', label: 'Review queue', count: d.pending.length }, { value: 'holds', label: 'Holds', count: d.holds.length }, { value: 'expiring', label: 'Expiring', count: d.expiring.length }, { value: 'checks', label: 'Registry checks' }]} />
        {tab === 'pending' && (
          <Card padded={false}>
            <Table rows={d.pending} empty={<Empty icon={<CheckCircle2 />} title="Review queue is empty" />} columns={[
              { key: 'o', header: 'Organisation', render: (c: Any) => c.org_name },
              { key: 't', header: 'Document', render: (c: Any) => <div><div className="font-medium">{titleCase(c.type)}</div><div className="text-xs text-ink-3">{titleCase(c.subject_type)}{c.number_masked ? ` · ${c.number_masked}` : ''}</div></div> },
              { key: 'v', header: 'Valid to', render: (c: Any) => dateOnly(c.valid_to) },
              { key: 'f', header: 'File', render: (c: Any) => (c.file_id ? <a className="text-xs text-brand hover:underline" href={`/api/v1/files/${c.file_id}`} target="_blank" rel="noreferrer">open</a> : '—') },
              { key: 's', header: 'Submitted', render: (c: Any) => ago(c.created_at) },
              { key: 'a', header: '', align: 'right', render: (c: Any) => <Button size="sm" onClick={() => setReview(c)}>Review</Button> },
            ]} />
          </Card>
        )}
        {tab === 'holds' && (
          <Card padded={false}>
            <Table rows={d.holds} onRowClick={(t: Any) => nav(`/app/ops/trips/${t.id}`)} empty={<Empty icon={<CheckCircle2 />} title="No trips held" />} columns={[
              { key: 'r', header: 'Trip', render: (t: Any) => <div><div className="font-medium">{t.ref}</div><div className="text-xs text-ink-3">{t.carrier}</div></div> },
              { key: 's', header: 'State', render: (t: Any) => <StatePill state={t.state} /> },
              { key: 'c', header: 'Clearance', render: (t: Any) => <StatePill state={t.clearance_status} /> },
              { key: 'e', header: 'E-way bill', render: (t: Any) => <StatePill state={t.ewb_status} /> },
              { key: 'w', header: 'Why', render: (t: Any) => <span className="text-xs">{(t.reasons ?? []).join('; ') || '—'}</span> },
              { key: 'p', header: 'Provisional expires', render: (t: Any) => dateTime(t.provisional_expires_at) },
              { key: 'pk', header: 'Pickup', render: (t: Any) => dateTime(t.planned_pickup_at) },
            ]} />
          </Card>
        )}
        {tab === 'expiring' && (
          <Card padded={false}>
            <Table rows={d.expiring} empty={<Empty title="Nothing expiring" />} columns={[
              { key: 'o', header: 'Organisation', render: (c: Any) => c.org_name },
              { key: 't', header: 'Document', render: (c: Any) => `${titleCase(c.type)} · ${titleCase(c.subject_type)}` },
              { key: 'v', header: 'Valid to', render: (c: Any) => dateOnly(c.valid_to) },
              { key: 'd', header: 'Days left', align: 'right', render: (c: Any) => <Badge tone={c.days_left < 0 ? 'bad' : c.days_left <= 7 ? 'warn' : 'neutral'}>{c.days_left < 0 ? 'expired' : `${c.days_left} d`}</Badge> },
            ]} />
          </Card>
        )}
        {tab === 'checks' && (
          <Card padded={false} subtitle="VAHAN, SARATHI, ULIP, GSTIN and e-way bill calls in the last 24 hours">
            <Table rows={d.checks} empty={<Empty title="No checks in the last 24 hours" />} columns={[
              { key: 'c', header: 'Check', render: (c: Any) => titleCase(c.check_name) },
              { key: 'o', header: 'Outcome', render: (c: Any) => <Badge tone={c.outcome === 'PASS' || c.outcome === 'OK' ? 'good' : c.outcome === 'ERROR' || c.outcome === 'TIMEOUT' ? 'serious' : 'warn'}>{titleCase(c.outcome)}</Badge> },
              { key: 'n', header: 'Count', align: 'right', render: (c: Any) => c.n },
            ]} />
          </Card>
        )}
      </div>
      <ReviewModal cred={review} onClose={() => setReview(null)} />
    </Page>
  );
}

function ReviewModal({ cred, onClose }: { cred: Any | null; onClose: () => void }) {
  const [note, setNote] = useState('');
  const act = useAction((approve: boolean) => api.post(`/api/v1/ops/credentials/${cred!.id}/review`, { approve, note }), { success: 'Decision recorded and the organisation notified', invalidate: [['ops-compliance']], onSuccess: () => { setNote(''); onClose(); } });
  return (
    <Modal open={!!cred} onClose={onClose} title={`Review ${titleCase(cred?.type)}`} footer={<><Button variant="secondary" onClick={() => act.mutate(false)} disabled={note.length < 3} loading={act.isPending && act.variables === false}>Reject</Button><Button variant="success" onClick={() => act.mutate(true)} disabled={note.length < 3} loading={act.isPending && act.variables === true}>Verify (E2)</Button></>}>
      <p className="mb-3 text-sm text-ink-2">{cred?.org_name} · {titleCase(cred?.subject_type)}{cred?.number_masked ? ` · ${cred.number_masked}` : ''}. A human document check grades the credential E2 for 90 days; a registry match upgrades it to E3.</p>
      {cred?.file_id && <a className="mb-3 inline-block text-sm text-brand hover:underline" href={`/api/v1/files/${cred.file_id}`} target="_blank" rel="noreferrer">Open the uploaded document</a>}
      <Field label="Note (sent to the organisation)"><Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Modal>
  );
}
