import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Banknote, CheckCircle2, Landmark, Lock, Play, Scale, ShieldAlert } from 'lucide-react';
import { api } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { ago, dateTime, money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Empty, Field, Grid, Loading, Modal, Page, Stat, StatePill, Table, Tabs, Textarea } from '../../components/ui';

type Any = Record<string, any>;

export default function OpsFinance() {
  const [tab, setTab] = useState('recon');
  const [payee, setPayee] = useState<Any | null>(null);
  const q = useQuery({ queryKey: ['ops-finance'], queryFn: () => api.get<Any>('/api/v1/ops/finance'), refetchInterval: 30_000 });
  const inv = [['ops-finance']];
  const recon = useAction(() => api.post<Any>('/api/v1/recon/run'), { success: (r: Any) => `Reconciliation ${String(r?.status ?? 'done').toLowerCase()}`, invalidate: inv });
  const payouts = useAction(() => api.post<Any>('/api/v1/payouts/run'), { success: (r: Any) => `${r.processed} payout(s) processed`, invalidate: inv });
  const sweep = useAction(() => api.post<Any>('/api/v1/treasury/sweep-commission'), { success: (r: Any) => (r.sweptMinor ? `${money(r.sweptMinor)} commission queued for sweep` : 'Nothing to sweep'), invalidate: inv });
  if (q.isLoading) return <Loading />;
  const d = q.data!;
  const r = d.recon;
  const healthy = r.status === 'HEALTHY_ZERO_DRIFT';
  const checks: Any[] = Array.isArray(r.lastRun?.checks) ? r.lastRun.checks : [];
  const m = d.margins;
  return (
    <Page
      title="Finance & reconciliation"
      subtitle="Escrow is reconciled against the bank statement every hour. Any drift is a P1 incident; a missed run trips the dead-man alert."
      actions={<>
        <Button variant="secondary" icon={<Scale size={15} />} onClick={() => recon.mutate(undefined)} loading={recon.isPending}>Run reconciliation</Button>
        <Button variant="secondary" icon={<Play size={15} />} onClick={() => payouts.mutate(undefined)} loading={payouts.isPending}>Process payouts</Button>
        <Button variant="secondary" icon={<Landmark size={15} />} onClick={() => sweep.mutate(undefined)} loading={sweep.isPending}>Sweep commission</Button>
      </>}
    >
      <div className="mb-4">
        {healthy
          ? <Callout tone="good" title="Escrow reconciled — zero drift">Last successful run {ago(new Date(Date.now() - r.lastSuccessAgeSeconds * 1000))}. Dead-man threshold {Math.round(r.deadManThresholdSeconds / 60)} minutes.</Callout>
          : <Callout tone="bad" title={titleCase(r.status)}>{r.status === 'P1_DRIFT_DETECTED' ? `Drift of ${money(r.lastRun?.drift_minor)} between the ledger and the bank. Payouts from escrow are frozen until resolved.` : r.status === 'NEVER_RUN' ? 'Reconciliation has never run.' : 'No healthy reconciliation within the dead-man window. Investigate the scheduler.'}</Callout>}
      </div>
      <Grid cols={4}>
        <Stat label="GMV (all time)" value={money(m.gmv, { compact: true })} hint={`${m.trips} trips`} icon={<Banknote size={16} />} />
        <Stat label="Platform fees" value={money(m.fees, { compact: true })} hint={m.gmv ? `take rate ${((Number(m.fees) / Number(m.gmv)) * 100).toFixed(2)}%` : undefined} icon={<Landmark size={16} />} tone="good" />
        <Stat label="Payouts on hold" value={d.holds.length} hint={money((d.holds as Any[]).reduce((s, h) => s + Number(h.amount_minor), 0))} icon={<Lock size={16} />} tone={d.holds.length ? 'warn' : 'neutral'} />
        <Stat label="Bank changes to approve" value={d.payees.length} icon={<ShieldAlert size={16} />} tone={d.payees.length ? 'brand' : 'neutral'} />
      </Grid>
      <div className="mt-4">
        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'recon', label: 'Reconciliation checks' }, { value: 'payees', label: 'Bank account changes', count: d.payees.length }, { value: 'holds', label: 'Holds', count: d.holds.length }, { value: 'ledger', label: 'Ledger by track' }, { value: 'audits', label: '3-way audits' }]} />
        {tab === 'recon' && (
          <div className="grid gap-4 xl:grid-cols-2">
            <Card title="Latest run" padded={false}>
              <Table rows={checks} empty={<Empty title="No run yet" />} columns={[
                { key: 'n', header: 'Check', render: (c: Any) => c.name },
                { key: 'o', header: 'Result', render: (c: Any) => (c.ok ? <Badge tone="good" icon={<CheckCircle2 size={12} />}>pass</Badge> : <Badge tone="bad" icon={<ShieldAlert size={12} />}>fail · {c.severity}</Badge>) },
                { key: 'v', header: 'Value', align: 'right', render: (c: Any) => (typeof c.value === 'number' && Math.abs(c.value) >= 100 ? money(c.value) : String(c.value)) },
              ]} />
            </Card>
            <Card title="Run history" padded={false}>
              <Table rows={r.history} dense empty={<Empty title="No history" />} columns={[
                { key: 'f', header: 'Finished', render: (h: Any) => dateTime(h.finished_at) },
                { key: 't', header: 'Trigger', render: (h: Any) => titleCase(h.trigger) },
                { key: 's', header: 'Status', render: (h: Any) => <StatePill state={h.status} /> },
                { key: 'd', header: 'Drift', align: 'right', render: (h: Any) => money(h.drift_minor) },
              ]} />
            </Card>
          </div>
        )}
        {tab === 'payees' && (
          <Card padded={false} subtitle="New payout accounts wait 48 hours and need a passed penny-drop name match plus your approval.">
            <Table rows={d.payees} empty={<Empty icon={<CheckCircle2 />} title="No pending changes" />} columns={[
              { key: 'o', header: 'Organisation', render: (p: Any) => <div><div className="font-medium">{p.org_name}</div><div className="text-xs text-ink-3">{p.org_type.toLowerCase()}</div></div> },
              { key: 'h', header: 'Holder', render: (p: Any) => p.holder_name },
              { key: 'b', header: 'Account', render: (p: Any) => `${p.bank_name ?? p.ifsc} ••${p.account_last4}` },
              { key: 'p', header: 'Penny drop', render: (p: Any) => <Badge tone={p.penny_drop_status === 'VERIFIED' ? 'good' : 'bad'}>{titleCase(p.penny_drop_status)}{p.name_match_score ? ` · ${p.name_match_score}%` : ''}</Badge> },
              { key: 'c', header: 'Cool-down ends', render: (p: Any) => dateTime(p.cooldown_until) },
              { key: 'a', header: '', align: 'right', render: (p: Any) => <Button size="sm" onClick={() => setPayee(p)}>Review</Button> },
            ]} />
          </Card>
        )}
        {tab === 'holds' && (
          <Card padded={false}>
            <Table rows={d.holds} empty={<Empty icon={<CheckCircle2 />} title="No payouts on hold" />} columns={[
              { key: 'o', header: 'Payee', render: (h: Any) => h.org_name },
              { key: 't', header: 'Trip', render: (h: Any) => h.trip_ref ?? '—' },
              { key: 'r', header: 'Reason', render: (h: Any) => <Badge tone="warn">{titleCase(h.hold_reason)}</Badge> },
              { key: 'a', header: 'Amount', align: 'right', render: (h: Any) => money(h.amount_minor) },
              { key: 'w', header: 'Since', render: (h: Any) => ago(h.created_at) },
            ]} />
          </Card>
        )}
        {tab === 'ledger' && (
          <div className="grid gap-4 xl:grid-cols-2">
            <Card title="Balances by custody track" subtitle="Tracks never mix: escrow money cannot fund off-escrow or advance obligations" padded={false}>
              <Table rows={d.tracks} dense columns={[{ key: 't', header: 'Track', render: (t: Any) => titleCase(t.track) }, { key: 'k', header: 'Kind', render: (t: Any) => titleCase(t.kind) }, { key: 'b', header: 'Balance', align: 'right', render: (t: Any) => money(t.balance) }]} />
            </Card>
            <Card title="Platform accounts" padded={false}>
              <Table rows={d.platform} dense columns={[{ key: 'n', header: 'Account', render: (a: Any) => <div><div>{a.name}</div><div className="font-mono text-[11px] text-ink-3">{a.code}</div></div> }, { key: 'b', header: 'Balance', align: 'right', render: (a: Any) => money(a.balance_minor) }]} />
            </Card>
          </div>
        )}
        {tab === 'audits' && (
          <Card padded={false} subtitle="Rate × proof × invoice must agree before any money is released">
            <Table rows={d.audits} empty={<Empty title="No audits yet" />} columns={[
              { key: 'r', header: 'Trip', render: (a: Any) => a.ref },
              { key: 'x', header: 'Rate', render: (a: Any) => <Badge tone={a.rate_ok ? 'good' : 'bad'}>{a.rate_ok ? 'ok' : 'mismatch'}</Badge> },
              { key: 'p', header: 'Proof', render: (a: Any) => <Badge tone={a.proof_ok ? 'good' : 'bad'}>{a.proof_ok ? 'ok' : 'insufficient'}</Badge> },
              { key: 'i', header: 'Invoice', render: (a: Any) => <Badge tone={a.invoice_ok ? 'good' : 'bad'}>{a.invoice_ok ? 'ok' : 'mismatch'}</Badge> },
              { key: 'res', header: 'Result', render: (a: Any) => <Badge tone={a.result === 'PASS' ? 'good' : a.result === 'OVERRIDE' ? 'warn' : 'bad'}>{a.result.toLowerCase()}</Badge> },
              { key: 'w', header: 'Audited', render: (a: Any) => dateTime(a.audited_at) },
            ]} />
          </Card>
        )}
      </div>
      <PayeeModal p={payee} onClose={() => setPayee(null)} />
    </Page>
  );
}

function PayeeModal({ p, onClose }: { p: Any | null; onClose: () => void }) {
  const [note, setNote] = useState('');
  const act = useAction((approve: boolean) => api.post(`/api/v1/ops/payee-accounts/${p!.id}/review`, { approve, note }), { success: 'Decision recorded', invalidate: [['ops-finance']], onSuccess: () => { setNote(''); onClose(); } });
  const early = p && new Date(p.cooldown_until) > new Date();
  return (
    <Modal open={!!p} onClose={onClose} title="Review bank account change" footer={<><Button variant="secondary" onClick={() => act.mutate(false)} disabled={note.length < 3}>Reject</Button><Button variant="success" onClick={() => act.mutate(true)} disabled={note.length < 3}>Approve</Button></>}>
      <p className="mb-3 text-sm text-ink-2">{p?.org_name}: {p?.holder_name}, {p?.bank_name ?? p?.ifsc} ••{p?.account_last4}. Penny-drop {String(p?.penny_drop_status ?? '').toLowerCase()}{p?.name_match_score ? `, name match ${p.name_match_score}%` : ''}.</p>
      {early && <Callout tone="warn">The 48-hour cool-down is still running. Approval takes effect only when it ends. Call the organisation's registered number to confirm the change first.</Callout>}
      <Field label="Note" className="mt-3"><Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Modal>
  );
}
