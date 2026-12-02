import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Gavel, ShieldCheck } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction, useBase } from '../../lib/hooks';
import { ago, dateTime, money, titleCase } from '../../lib/format';
import { Badge, Button, Card, Empty, Field, Input, Loading, Modal, Page, Select, StatePill, Table, Tabs } from '../../components/ui';

type Any = Record<string, any>;

export default function Disputes() {
  const nav = useNavigate();
  const base = useBase();
  const { me } = useAuth();
  const [tab, setTab] = useState('disputes');
  const d = useQuery({ queryKey: ['disputes'], queryFn: () => api.get<Any[]>('/api/v1/disputes') });
  const c = useQuery({ queryKey: ['claims'], queryFn: () => api.get<Any[]>('/api/v1/claims') });
  return (
    <Page title="Disputes & claims" subtitle="Evidence-backed resolution: each case links to the trip's tamper-evident chain. Payouts on disputed trips are held, never silently changed.">
      <Tabs value={tab} onChange={setTab} tabs={[{ value: 'disputes', label: 'Disputes', count: d.data?.length }, { value: 'claims', label: 'Insurance claims', count: c.data?.length }]} />
      {tab === 'disputes' && (
        <Card padded={false}>
          {d.isLoading ? <Loading /> : <Table rows={d.data ?? []} onRowClick={(r) => nav(`${base}/disputes/${r.id}`)} empty={<Empty icon={<Gavel />} title="No disputes" body="Raise one from a delivered trip if something went wrong." />} columns={[
            { key: 'r', header: 'Case', render: (r) => <div><div className="font-medium">{r.ref}</div><div className="text-xs text-ink-3">{r.trip_ref}</div></div> },
            { key: 't', header: 'Type', render: (r) => titleCase(r.type) },
            { key: 'p', header: 'Parties', render: (r) => <span className="text-xs">{r.raised_by_name} → {r.against_name}</span> },
            { key: 'c', header: 'Claimed', align: 'right', render: (r) => money(r.claimed_minor) },
            { key: 's', header: 'Status', render: (r) => <StatePill state={r.status} /> },
            { key: 'sla', header: 'SLA', render: (r) => (['OPEN', 'UNDER_REVIEW', 'AWAITING_INFO'].includes(r.status) ? <span className={new Date(r.sla_due_at) < new Date() ? 'text-critical' : ''}>{ago(r.sla_due_at)}</span> : dateTime(r.resolved_at)) },
          ]} />}
        </Card>
      )}
      {tab === 'claims' && (
        <Card padded={false} action={me?.org.type === 'SHIPPER' && <NewClaim />} title="Claims">
          {c.isLoading ? <Loading /> : <Table rows={c.data ?? []} empty={<Empty icon={<ShieldCheck />} title="No claims" body="Insure a shipment from its detail page; claims are filed with the evidence packet attached automatically." />} columns={[{ key: 'r', header: 'Claim', render: (r: Any) => r.ref }, { key: 't', header: 'Trip', render: (r: Any) => r.trip_ref }, { key: 'y', header: 'Type', render: (r: Any) => titleCase(r.type) }, { key: 'p', header: 'Policy', render: (r: Any) => r.policy_no ?? <Badge tone="warn">uninsured</Badge> }, { key: 'c', header: 'Claimed', align: 'right', render: (r: Any) => money(r.claimed_minor) }, { key: 'a', header: 'Approved', align: 'right', render: (r: Any) => money(r.approved_minor) }, { key: 's', header: 'Status', render: (r: Any) => <StatePill state={r.status === 'SETTLED' || r.status === 'APPROVED' ? 'RESOLVED' : r.status === 'REJECTED' ? 'REJECTED' : 'UNDER_REVIEW'} label={titleCase(r.status)} /> }]} />}
        </Card>
      )}
    </Page>
  );
}

function NewClaim() {
  const [open, setOpen] = useState(false);
  const trips = useQuery({ queryKey: ['trips', 'delivered'], queryFn: () => api.get<Any[]>('/api/v1/trips?limit=100'), enabled: open });
  const [f, setF] = useState({ tripId: '', type: 'DAMAGE', amount: '', description: '' });
  const act = useAction(() => api.post<Any>(`/api/v1/trips/${f.tripId}/claims`, { type: f.type, claimedMinor: Math.round(Number(f.amount) * 100), description: f.description }), { success: (r: Any) => `Claim ${r.ref} filed${r.insured ? ' with the insurer' : ''}`, invalidate: [['claims']], onSuccess: () => setOpen(false) });
  const delivered = (trips.data ?? []).filter((t) => ['DELIVERED_CLEAN', 'DELIVERED_EXCEPTION', 'AUDITED_3WAY', 'SETTLED', 'DISPUTED_HOLD', 'CANCELLED_ABORTED'].includes(t.state));
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)}>File a claim</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="File a cargo claim" footer={<Button onClick={() => act.mutate(undefined)} disabled={!f.tripId || f.description.length < 10} loading={act.isPending}>File claim</Button>}>
        <div className="space-y-3">
          <Field label="Trip"><Select value={f.tripId} onChange={(e) => setF({ ...f, tripId: e.target.value })}><option value="">Choose…</option>{delivered.map((t) => <option key={t.id} value={t.id}>{t.ref} · {t.origin_name} → {t.dest_name}</option>)}</Select></Field>
          <Field label="Type"><Select value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}>{['DAMAGE', 'SHORTAGE', 'THEFT', 'LOSS', 'DELAY'].map((t) => <option key={t}>{t}</option>)}</Select></Field>
          <Field label="Amount (₹)"><Input type="number" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
          <Field label="What happened"><textarea className="block w-full rounded-lg border border-line px-3 py-2 text-sm" rows={3} value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
        </div>
      </Modal>
    </>
  );
}
