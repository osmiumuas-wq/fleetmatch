import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Building2, Plus } from 'lucide-react';
import { api } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { dateOnly, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Empty, Field, Input, Loading, Modal, Page, Select, StatePill, Table, Tabs, Textarea } from '../../components/ui';

type Any = Record<string, any>;

export default function Orgs() {
  const [type, setType] = useState('all');
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<Any | null>(null);
  const [create, setCreate] = useState(false);
  const r = useQuery({ queryKey: ['ops-orgs', type, q], queryFn: () => api.get<Any[]>(`/api/v1/ops/orgs?limit=200${type !== 'all' ? `&status=${type}` : ''}${q ? `&q=${encodeURIComponent(q)}` : ''}`) });
  return (
    <Page title="Organisations" subtitle="Shippers, carriers, brokers and service partners on the network: verification, trust and account status." actions={<Button icon={<Plus size={15} />} onClick={() => setCreate(true)}>Onboard organisation</Button>}>
      <Tabs value={type} onChange={setType} tabs={[{ value: 'all', label: 'All' }, { value: 'SHIPPER', label: 'Shippers' }, { value: 'CARRIER', label: 'Carriers' }, { value: 'BROKER', label: 'Brokers' }, { value: 'PARTNER', label: 'Partners' }]} />
      <Card padded={false} title={`${r.data?.length ?? 0} organisations`} action={<Input className="w-56" placeholder="Search by name" value={q} onChange={(e) => setQ(e.target.value)} />}>
        {r.isLoading ? <Loading /> : (
          <Table rows={(r.data ?? []).filter((o) => o.type !== 'PLATFORM')} onRowClick={setSel} empty={<Empty icon={<Building2 />} title="No organisations" />} columns={[
            { key: 'n', header: 'Organisation', render: (o) => <div><div className="font-medium">{o.name}</div><div className="text-xs text-ink-3">{o.type.toLowerCase()}{o.city ? ` · ${o.city}` : ''}</div></div> },
            { key: 'k', header: 'KYC', render: (o) => <Badge tone={o.kyc_status === 'VERIFIED' ? 'good' : o.kyc_status === 'REJECTED' ? 'bad' : 'warn'}>{o.kyc_status.toLowerCase()}</Badge> },
            { key: 't', header: 'Trust', align: 'right', render: (o) => <span className={o.trust_score < 55 ? 'text-critical' : ''}>{o.trust_score}</span> },
            { key: 'r', header: 'Rating', align: 'right', render: (o) => (o.rating_count ? `${Number(o.rating_avg).toFixed(1)}★ (${o.rating_count})` : '—') },
            { key: 'm', header: 'Members', align: 'right', render: (o) => o.members },
            { key: 'v', header: 'Vehicles', align: 'right', render: (o) => o.vehicles || '—' },
            { key: 's', header: 'Signals', align: 'right', render: (o) => (o.open_signals ? <Badge tone="warn">{o.open_signals}</Badge> : '—') },
            { key: 'st', header: 'Status', render: (o) => <StatePill state={o.status === 'SUSPENDED' ? 'BLOCKED' : o.status} label={o.status.toLowerCase()} /> },
            { key: 'j', header: 'Joined', render: (o) => dateOnly(o.created_at) },
          ]} />
        )}
      </Card>
      <OrgModal org={sel} onClose={() => setSel(null)} />
      <CreateModal open={create} onClose={() => setCreate(false)} />
    </Page>
  );
}

function OrgModal({ org, onClose }: { org: Any | null; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const act = useAction((body: Any) => api.post(`/api/v1/ops/orgs/${org!.id}/status`, { ...body, reason }), { success: 'Organisation updated and notified', invalidate: [['ops-orgs']], onSuccess: () => { setReason(''); onClose(); } });
  if (!org) return null;
  const s = org.settings ?? {};
  const ok = reason.length >= 3;
  return (
    <Modal open onClose={onClose} title={org.name} wide>
      <div className="mb-4 grid gap-2 text-sm sm:grid-cols-3">
        <div><span className="text-ink-3">Type</span><div className="font-medium">{titleCase(org.type)}</div></div>
        <div><span className="text-ink-3">KYC</span><div className="font-medium">{titleCase(org.kyc_status)}</div></div>
        <div><span className="text-ink-3">Trust score</span><div className="font-medium">{org.trust_score}</div></div>
        <div><span className="text-ink-3">PAN verified</span><div className="font-medium">{s.panVerified ? 'Yes' : 'No'}</div></div>
        <div><span className="text-ink-3">Payment-aggregator KYC</span><div className="font-medium">{s.paKycVerified ? 'Yes' : 'No'}</div></div>
        <div><span className="text-ink-3">GST regime</span><div className="font-medium">{s.gstRegime ? String(s.gstRegime).replace(/_/g, ' ') : '—'}</div></div>
      </div>
      {org.open_signals > 0 && <Callout tone="warn">{org.open_signals} open risk signal(s). Review them in the Risk centre before reinstating.</Callout>}
      <Field label="Reason (sent to the organisation and written to the audit log)" className="mt-3"><Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      <div className="mt-3 flex flex-wrap gap-2">
        {org.kyc_status !== 'VERIFIED' && <Button variant="success" disabled={!ok} onClick={() => act.mutate({ kycStatus: 'VERIFIED' })}>Mark KYC verified</Button>}
        {org.kyc_status !== 'REJECTED' && <Button variant="secondary" disabled={!ok} onClick={() => act.mutate({ kycStatus: 'REJECTED' })}>Reject KYC</Button>}
        {!s.paKycVerified && <Button variant="secondary" disabled={!ok} onClick={() => act.mutate({ paKycVerified: true })}>Confirm PA sub-merchant KYC</Button>}
        {org.status === 'ACTIVE'
          ? <Button variant="danger" disabled={!ok} onClick={() => act.mutate({ status: 'SUSPENDED' })}>Suspend</Button>
          : <Button disabled={!ok} onClick={() => act.mutate({ status: 'ACTIVE' })}>Reinstate</Button>}
      </div>
    </Modal>
  );
}

function CreateModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [f, setF] = useState({ type: 'SHIPPER', name: '', ownerName: '', ownerEmail: '', ownerPassword: '' });
  const act = useAction(() => api.post('/api/v1/orgs', f), { success: 'Organisation created; share the owner login securely', invalidate: [['ops-orgs']], onSuccess: () => { setF({ type: 'SHIPPER', name: '', ownerName: '', ownerEmail: '', ownerPassword: '' }); onClose(); } });
  return (
    <Modal open={open} onClose={onClose} title="Onboard an organisation" footer={<Button onClick={() => act.mutate(undefined)} disabled={f.name.length < 2 || f.ownerPassword.length < 8 || !f.ownerEmail.includes('@')} loading={act.isPending}>Create</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Type"><Select value={f.type} onChange={(e) => setF({ ...f, type: e.target.value })}>{['SHIPPER', 'CARRIER', 'BROKER', 'PARTNER'].map((t) => <option key={t} value={t}>{titleCase(t)}</option>)}</Select></Field>
        <Field label="Organisation name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Owner name"><Input value={f.ownerName} onChange={(e) => setF({ ...f, ownerName: e.target.value })} /></Field>
        <Field label="Owner e-mail"><Input type="email" value={f.ownerEmail} onChange={(e) => setF({ ...f, ownerEmail: e.target.value })} /></Field>
        <Field label="Temporary password" hint="At least 8 characters" className="sm:col-span-2"><Input type="password" autoComplete="new-password" value={f.ownerPassword} onChange={(e) => setF({ ...f, ownerPassword: e.target.value })} /></Field>
      </div>
    </Modal>
  );
}
