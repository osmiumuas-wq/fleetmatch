import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Fingerprint, Scale, ShieldAlert, ShieldCheck } from 'lucide-react';
import { api } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { ago, titleCase } from '../../lib/format';
import { Badge, Button, Card, Empty, Field, Grid, Loading, Modal, Page, Severity, Stat, Table, Tabs, Textarea } from '../../components/ui';
import { HBars } from '../../components/charts';

type Any = Record<string, any>;

export default function RiskCentre() {
  const [tab, setTab] = useState('signals');
  const [signal, setSignal] = useState<Any | null>(null);
  const [appeal, setAppeal] = useState<Any | null>(null);
  const q = useQuery({ queryKey: ['ops-risk'], queryFn: () => api.get<Any>('/api/v1/ops/risk'), refetchInterval: 30_000 });
  if (q.isLoading) return <Loading />;
  const d = q.data!;
  const open = (d.signals as Any[]).filter((s) => s.status === 'OPEN');
  const pendingAppeals = (d.appeals as Any[]).filter((a) => a.status === 'OPEN' || a.status === 'PENDING');
  return (
    <Page title="Risk & assurance centre" subtitle="Fraud signals with the evidence behind them. Every signal is explainable, reviewed by a person, and every trust penalty can be appealed.">
      <Grid cols={4}>
        <Stat label="Open signals" value={open.length} icon={<ShieldAlert size={16} />} tone={open.length ? 'warn' : 'good'} />
        <Stat label="Critical / high" value={open.filter((s) => s.severity === 'CRITICAL' || s.severity === 'HIGH').length} icon={<Fingerprint size={16} />} tone="bad" />
        <Stat label="Open cases" value={(d.cases as Any[]).filter((c) => c.status === 'OPEN' || c.status === 'INVESTIGATING').length} icon={<Scale size={16} />} />
        <Stat label="Appeals waiting" value={pendingAppeals.length} icon={<ShieldCheck size={16} />} tone={pendingAppeals.length ? 'brand' : 'neutral'} />
      </Grid>
      <div className="mt-4 grid gap-4 xl:grid-cols-2">
        <Card title="Signals by rule">
          <HBars data={(d.byRule as Any[]).map((r) => ({ label: titleCase(r.rule), value: r.n, hint: `${r.open} open · ${r.severity.toLowerCase()}` }))} />
        </Card>
        <Card title="Highest-risk organisations" padded={false}>
          <Table rows={d.riskiest} dense empty={<Empty title="No organisation has open signals" />} columns={[
            { key: 'n', header: 'Organisation', render: (o: Any) => <div><div className="font-medium">{o.name}</div><div className="text-xs text-ink-3">{o.type.toLowerCase()}</div></div> },
            { key: 's', header: 'Open', align: 'right', render: (o: Any) => o.open_signals },
            { key: 'm', header: 'Max score', align: 'right', render: (o: Any) => o.max_score },
            { key: 't', header: 'Trust', align: 'right', render: (o: Any) => o.trust_score },
          ]} />
        </Card>
      </div>
      <div className="mt-4">
        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'signals', label: 'Signals', count: open.length }, { value: 'cases', label: 'Cases', count: d.cases.length }, { value: 'appeals', label: 'Trust appeals', count: pendingAppeals.length }]} />
        {tab === 'signals' && (
          <Card padded={false}>
            <Table rows={d.signals} empty={<Empty icon={<ShieldCheck />} title="No signals" />} columns={[
              { key: 's', header: 'Severity', render: (s: Any) => <Severity level={s.severity} /> },
              { key: 'r', header: 'Rule', render: (s: Any) => <div><div className="font-medium">{s.title}</div><div className="max-w-md text-xs text-ink-3">{titleCase(s.rule)} · {s.explanation}</div></div> },
              { key: 'o', header: 'Organisation', render: (s: Any) => s.org_name ?? '—' },
              { key: 't', header: 'Trip', render: (s: Any) => s.trip_ref ?? '—' },
              { key: 'sc', header: 'Score', align: 'right', render: (s: Any) => s.score },
              { key: 'w', header: 'Raised', render: (s: Any) => ago(s.created_at) },
              { key: 'st', header: 'Status', render: (s: Any) => <Badge tone={s.status === 'OPEN' ? 'warn' : s.status === 'CONFIRMED' ? 'bad' : 'neutral'}>{s.status.toLowerCase()}</Badge> },
              { key: 'a', header: '', align: 'right', render: (s: Any) => s.status === 'OPEN' && <Button size="sm" onClick={() => setSignal(s)}>Review</Button> },
            ]} />
          </Card>
        )}
        {tab === 'cases' && (
          <Card padded={false}>
            <Table rows={d.cases} empty={<Empty title="No cases" />} columns={[
              { key: 'r', header: 'Case', render: (c: Any) => c.ref ?? c.id.slice(0, 8) },
              { key: 'o', header: 'Organisation', render: (c: Any) => c.org_name ?? '—' },
              { key: 't', header: 'Title', render: (c: Any) => c.title ?? titleCase(c.kind) },
              { key: 's', header: 'Status', render: (c: Any) => <Badge>{titleCase(c.status)}</Badge> },
              { key: 'w', header: 'Opened', render: (c: Any) => ago(c.created_at) },
            ]} />
          </Card>
        )}
        {tab === 'appeals' && (
          <Card padded={false}>
            <Table rows={d.appeals} empty={<Empty title="No appeals" />} columns={[
              { key: 'o', header: 'Organisation', render: (a: Any) => a.org_name },
              { key: 'e', header: 'Penalty', render: (a: Any) => <div><div>{titleCase(a.kind)} <Badge tone="bad">{a.delta}</Badge></div><div className="text-xs text-ink-3">{a.event_reason}</div></div> },
              { key: 'r', header: 'Their reason', render: (a: Any) => <span className="text-xs">{a.reason}</span> },
              { key: 's', header: 'Status', render: (a: Any) => <Badge tone={a.status === 'ACCEPTED' ? 'good' : a.status === 'REJECTED' ? 'neutral' : 'warn'}>{a.status.toLowerCase()}</Badge> },
              { key: 'a', header: '', align: 'right', render: (a: Any) => (a.status === 'OPEN' || a.status === 'PENDING') && <Button size="sm" onClick={() => setAppeal(a)}>Decide</Button> },
            ]} />
          </Card>
        )}
      </div>
      <SignalModal s={signal} onClose={() => setSignal(null)} />
      <AppealModal a={appeal} onClose={() => setAppeal(null)} />
    </Page>
  );
}

function SignalModal({ s, onClose }: { s: Any | null; onClose: () => void }) {
  const [note, setNote] = useState('');
  const act = useAction((confirm: boolean) => api.post(`/api/v1/ops/risk/signals/${s!.id}/review`, { confirm, note }), { success: 'Signal reviewed', invalidate: [['ops-risk']], onSuccess: () => { setNote(''); onClose(); } });
  return (
    <Modal open={!!s} onClose={onClose} title={`Review: ${titleCase(s?.rule)}`} footer={<><Button variant="secondary" onClick={() => act.mutate(false)} disabled={note.length < 3}>Dismiss (false positive)</Button><Button variant="danger" onClick={() => act.mutate(true)} disabled={note.length < 3}>Confirm risk</Button></>}>
      <pre className="scroll-thin mb-3 max-h-48 overflow-auto rounded-lg bg-slate-50 p-3 text-xs">{JSON.stringify(s?.evidence ?? s?.detail ?? {}, null, 2)}</pre>
      <p className="mb-2 text-sm font-medium">{s?.title}</p>
      <p className="mb-3 text-sm text-ink-2">{s?.explanation}</p>
      <p className="mb-3 text-sm text-ink-2">Confirming records an appealable trust event against the organisation. Dismissing closes the signal with your note.</p>
      <Field label="Reasoning"><Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Modal>
  );
}

function AppealModal({ a, onClose }: { a: Any | null; onClose: () => void }) {
  const [resolution, setResolution] = useState('');
  const act = useAction((accept: boolean) => api.post(`/api/v1/ops/appeals/${a!.id}/decide`, { accept, resolution }), { success: 'Appeal decided', invalidate: [['ops-risk']], onSuccess: () => { setResolution(''); onClose(); } });
  return (
    <Modal open={!!a} onClose={onClose} title="Decide trust appeal" footer={<><Button variant="secondary" onClick={() => act.mutate(false)} disabled={resolution.length < 3}>Uphold penalty</Button><Button variant="success" onClick={() => act.mutate(true)} disabled={resolution.length < 3}>Accept appeal (reverse)</Button></>}>
      <p className="mb-3 text-sm text-ink-2"><strong>{a?.org_name}</strong>: “{a?.reason}”</p>
      <Field label="Resolution (shared with the organisation)"><Textarea rows={3} value={resolution} onChange={(e) => setResolution(e.target.value)} /></Field>
    </Modal>
  );
}
