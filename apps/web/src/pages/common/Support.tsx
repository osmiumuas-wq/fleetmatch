import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { LifeBuoy, Plus } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction, useBase } from '../../lib/hooks';
import { ago, titleCase } from '../../lib/format';
import { Badge, Button, Card, Empty, Field, Input, Loading, Modal, Page, Select, Table, Tabs, Textarea } from '../../components/ui';

type Any = Record<string, any>;
const PRIORITY_TONE: Record<string, 'bad' | 'serious' | 'info' | 'neutral'> = { URGENT: 'bad', HIGH: 'serious', NORMAL: 'info', LOW: 'neutral' };

export default function Support() {
  const nav = useNavigate();
  const base = useBase();
  const { me } = useAuth();
  const [status, setStatus] = useState('');
  const [open, setOpen] = useState(false);
  const ops = !!me?.isPlatform;
  const q = useQuery({ queryKey: ['tickets', status], queryFn: () => api.get<Any[]>(`/api/v1/support/tickets?limit=200${status ? `&status=${status}` : ''}`), refetchInterval: 20_000 });
  return (
    <Page title={ops ? 'Support desk' : 'Support'} subtitle={ops ? 'Tickets from every organisation, ordered by priority and SLA. Safety tickets are always urgent.' : 'Talk to FleetMatch. Safety issues are handled first, around the clock.'} actions={!ops && <Button icon={<Plus size={15} />} onClick={() => setOpen(true)}>New ticket</Button>}>
      {ops && <Tabs value={status} onChange={setStatus} tabs={[{ value: '', label: 'All' }, { value: 'OPEN', label: 'Open' }, { value: 'PENDING_INTERNAL', label: 'Internal' }, { value: 'PENDING_CUSTOMER', label: 'Waiting on customer' }, { value: 'RESOLVED', label: 'Resolved' }]} />}
      <Card padded={false}>
        {q.isLoading ? <Loading /> : (
          <Table rows={q.data ?? []} onRowClick={(t) => nav(`${base}/support/${t.id}`)} empty={<Empty icon={<LifeBuoy />} title="No tickets" body={ops ? undefined : 'Open one any time — about a trip, a payment, your account or anything else.'} />} columns={[
            { key: 'r', header: 'Ticket', render: (t) => <div><div className="font-medium">{t.subject}</div><div className="text-xs text-ink-3">{t.ref}{ops ? ` · ${t.org_name}` : ''} · {titleCase(t.category)}</div></div> },
            { key: 'p', header: 'Priority', render: (t) => <Badge tone={PRIORITY_TONE[t.priority] ?? 'neutral'}>{t.priority.toLowerCase()}</Badge> },
            { key: 's', header: 'Status', render: (t) => <Badge tone={t.status === 'RESOLVED' || t.status === 'CLOSED' ? 'good' : t.status === 'PENDING_CUSTOMER' ? 'warn' : 'info'}>{titleCase(t.status)}</Badge> },
            { key: 'sla', header: 'SLA', render: (t) => (['RESOLVED', 'CLOSED'].includes(t.status) ? '—' : <span className={t.sla_breached || new Date(t.sla_due_at) < new Date() ? 'font-medium text-critical' : ''}>{ago(t.sla_due_at)}</span>) },
            { key: 'u', header: 'Updated', render: (t) => ago(t.updated_at ?? t.created_at) },
          ]} />
        )}
      </Card>
      <NewTicket open={open} onClose={() => setOpen(false)} onCreated={(id) => nav(`${base}/support/${id}`)} />
    </Page>
  );
}

function NewTicket({ open, onClose, onCreated }: { open: boolean; onClose: () => void; onCreated: (id: string) => void }) {
  const { me } = useAuth();
  const [f, setF] = useState({ category: 'TRIP', priority: 'NORMAL', subject: '', body: '' });
  const act = useAction(() => api.post<Any>('/api/v1/support/tickets', { ...f, language: me?.user.locale }), { success: (r: Any) => `Ticket ${r.ref} opened`, invalidate: [['tickets']], onSuccess: (r: Any) => { onClose(); onCreated(r.id); } });
  return (
    <Modal open={open} onClose={onClose} title="New support ticket" footer={<Button onClick={() => act.mutate(undefined)} disabled={f.subject.length < 5 || f.body.length < 5} loading={act.isPending}>Send</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="About"><Select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value })}>{['TRIP', 'PAYMENT', 'ACCOUNT', 'MARKETPLACE', 'TECHNICAL', 'COMPLIANCE', 'SAFETY', 'OTHER'].map((c) => <option key={c} value={c}>{titleCase(c)}</option>)}</Select></Field>
        <Field label="Priority" hint={f.category === 'SAFETY' ? 'Safety tickets are always urgent' : undefined}><Select value={f.category === 'SAFETY' ? 'URGENT' : f.priority} disabled={f.category === 'SAFETY'} onChange={(e) => setF({ ...f, priority: e.target.value })}>{['LOW', 'NORMAL', 'HIGH', 'URGENT'].map((p) => <option key={p} value={p}>{titleCase(p)}</option>)}</Select></Field>
        <Field label="Subject" className="sm:col-span-2"><Input value={f.subject} onChange={(e) => setF({ ...f, subject: e.target.value })} /></Field>
        <Field label="What happened" className="sm:col-span-2"><Textarea rows={4} value={f.body} onChange={(e) => setF({ ...f, body: e.target.value })} placeholder="Include the trip or invoice reference if there is one" /></Field>
      </div>
    </Modal>
  );
}
