import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Receipt } from 'lucide-react';
import { ORDER_STATUS_FLOW } from '@fleetmatch/shared';
import { api } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { ago, dateTime, money, titleCase } from '../../lib/format';
import { Button, Card, Empty, Field, Input, Loading, Modal, Page, StatePill, Table, Tabs } from '../../components/ui';

type Any = Record<string, any>;
const FLOW = ORDER_STATUS_FLOW as unknown as Record<string, readonly string[]>;
const CLOSED = ['COMPLETED', 'CANCELLED', 'REJECTED', 'NO_SHOW'];
const VERB: Record<string, string> = { ACCEPTED: 'Accept', PREPARING: 'Start preparing', DISPATCHED: 'Mark dispatched', CONFIRMED: 'Confirm', CHECKED_IN: 'Check in', ASSIGNED: 'Assign crew', EN_ROUTE: 'On the way', ON_SITE: 'On site' };

export default function PartnerOrders() {
  const [tab, setTab] = useState('open');
  const [completing, setCompleting] = useState<Any | null>(null);
  const q = useQuery({ queryKey: ['orders', 'partner'], queryFn: () => api.get<Any[]>('/api/v1/orders?side=partner'), refetchInterval: 10_000 });
  const move = useAction((a: { id: string; status: string }) => api.post(`/api/v1/orders/${a.id}/status`, { status: a.status }), { success: 'Order updated', invalidate: [['orders'], ['partner-earnings']] });
  const all = q.data ?? [];
  const rows = tab === 'open' ? all.filter((o) => !CLOSED.includes(o.status)) : tab === 'done' ? all.filter((o) => o.status === 'COMPLETED') : all.filter((o) => CLOSED.includes(o.status) && o.status !== 'COMPLETED');
  const step = (o: Any) => (FLOW[o.mode] ?? []).indexOf(o.status);
  const next = (o: Any) => (FLOW[o.mode] ?? [])[step(o) + 1];
  return (
    <Page title="Orders & bookings" subtitle="Move each request through fulfilment. Completion needs the customer's 4-digit code — proof the service really happened before you are paid.">
      <Tabs value={tab} onChange={setTab} tabs={[{ value: 'open', label: 'Open', count: all.filter((o) => !CLOSED.includes(o.status)).length }, { value: 'done', label: 'Completed' }, { value: 'closed', label: 'Cancelled / rejected' }]} />
      <Card padded={false}>
        {q.isLoading ? <Loading /> : (
          <Table rows={rows} empty={<Empty icon={<Receipt />} title="Nothing here" />} columns={[
            { key: 'r', header: 'Order', render: (o) => <div><div className="font-medium">{o.ref}</div><div className="text-xs text-ink-3">{titleCase(o.mode)} · {titleCase(o.category)} · {o.service_name}</div></div> },
            { key: 'i', header: 'Items', render: (o) => <span className="text-xs">{(o.lines ?? []).map((li: Any) => `${li.qty}× ${li.name}`).join(', ')}</span> },
            { key: 'w', header: 'When', render: (o) => (o.scheduled_for ? dateTime(o.scheduled_for) : ago(o.created_at)) },
            { key: 't', header: 'Total', align: 'right', render: (o) => money(o.total_minor) },
            { key: 'p', header: 'Payment', render: (o) => <span className="text-xs">{titleCase(o.payment_method)}</span> },
            { key: 's', header: 'Status', render: (o) => <StatePill state={o.status} /> },
            {
              key: 'a', header: '', align: 'right', render: (o) => CLOSED.includes(o.status) ? null : (
                <div className="flex justify-end gap-1.5">
                  {next(o) === 'COMPLETED'
                    ? <Button size="sm" variant="success" onClick={() => setCompleting(o)}>Complete</Button>
                    : next(o) && <Button size="sm" onClick={() => move.mutate({ id: o.id, status: next(o)! })} loading={move.isPending && move.variables?.id === o.id}>{VERB[next(o)!] ?? titleCase(next(o))}</Button>}
                  {step(o) === 0 && <Button size="sm" variant="ghost" onClick={() => move.mutate({ id: o.id, status: 'REJECTED' })}>Reject</Button>}
                  {o.mode === 'BOOKING' && step(o) >= 1 && <Button size="sm" variant="ghost" onClick={() => move.mutate({ id: o.id, status: 'NO_SHOW' })}>No-show</Button>}
                </div>
              ),
            },
          ]} />
        )}
      </Card>
      <CompleteModal order={completing} onClose={() => setCompleting(null)} />
    </Page>
  );
}

function CompleteModal({ order, onClose }: { order: Any | null; onClose: () => void }) {
  const [code, setCode] = useState('');
  const act = useAction(() => api.post(`/api/v1/orders/${order!.id}/status`, { status: 'COMPLETED', code }), { success: 'Completed — payment recorded on the marketplace ledger', invalidate: [['orders'], ['partner-earnings']], onSuccess: () => { setCode(''); onClose(); } });
  return (
    <Modal open={!!order} onClose={onClose} title={`Complete ${order?.ref ?? ''}`} footer={<Button variant="success" onClick={() => act.mutate(undefined)} disabled={!/^\d{4}$/.test(code)} loading={act.isPending}>Confirm completion</Button>}>
      <p className="mb-3 text-sm text-ink-2">Ask the customer for the 4-digit code shown in their FleetMatch app. A wrong code is rejected, so nobody can mark a service done that never happened.</p>
      <Field label="Customer code"><Input value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 4))} inputMode="numeric" autoFocus className="text-center font-mono text-2xl tracking-[0.5em]" /></Field>
    </Modal>
  );
}
