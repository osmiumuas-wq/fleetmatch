import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Send, Star } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction, useBase } from '../../lib/hooks';
import { ago, dateTime, titleCase } from '../../lib/format';
import { Badge, Button, Card, KeyVal, Loading, Page, Select, Textarea, cx } from '../../components/ui';

type Any = Record<string, any>;

export default function TicketDetail() {
  const { id } = useParams();
  const base = useBase();
  const { me } = useAuth();
  const ops = !!me?.isPlatform;
  const q = useQuery({ queryKey: ['ticket', id], queryFn: () => api.get<Any>(`/api/v1/support/tickets/${id}`), refetchInterval: 15_000 });
  const [body, setBody] = useState('');
  const [internal, setInternal] = useState(false);
  const [status, setStatus] = useState('');
  const send = useAction(() => api.post(`/api/v1/support/tickets/${id}/messages`, { body, internal, status: status || undefined }), { success: 'Sent', invalidate: [['ticket', id], ['tickets']], onSuccess: () => { setBody(''); setStatus(''); } });
  const csat = useAction((score: number) => api.post(`/api/v1/support/tickets/${id}/csat`, { score }), { success: 'Thanks for the feedback', invalidate: [['ticket', id]] });
  if (q.isLoading) return <Loading />;
  const t = q.data!;
  const closed = t.status === 'RESOLVED' || t.status === 'CLOSED';
  return (
    <Page back={<Link to={`${base}/support`} className="mb-3 inline-flex items-center gap-1 text-sm text-ink-3 hover:text-ink"><ArrowLeft size={15} /> Support</Link>} title={t.subject} subtitle={`${t.ref} · ${titleCase(t.category)} · opened ${ago(t.created_at)}`}>
      <div className="grid gap-4 xl:grid-cols-3">
        <Card title="Conversation" className="xl:col-span-2" padded={false}>
          <ul className="space-y-3 p-4">
            {(t.messages as Any[]).map((m) => (
              <li key={m.id} className={cx('rounded-xl p-3 text-sm', m.internal ? 'border border-dashed border-amber-300 bg-amber-50' : m.author_side === 'AGENT' ? (ops ? 'ml-8 bg-sky-50' : 'mr-8 bg-slate-50') : ops ? 'mr-8 bg-slate-50' : 'ml-8 bg-sky-50')}>
                <div className="mb-1 flex items-center gap-2 text-xs text-ink-3"><span className="font-medium text-ink-2">{m.author_side === 'AGENT' ? 'FleetMatch support' : ops ? 'Customer' : 'You'}</span>{m.internal && <Badge tone="warn">internal note</Badge>}<span>{dateTime(m.created_at)}</span></div>
                <div className="whitespace-pre-wrap">{m.body}</div>
              </li>
            ))}
          </ul>
          <div className="border-t border-line p-4">
            <Textarea rows={3} value={body} onChange={(e) => setBody(e.target.value)} placeholder={closed && !ops ? 'Reply to reopen this ticket' : 'Write a reply…'} />
            <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
              {ops ? (
                <div className="flex items-center gap-3">
                  <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} /> Internal note</label>
                  <Select className="h-8 w-48 py-1 text-xs" value={status} onChange={(e) => setStatus(e.target.value)}><option value="">Status: waiting on customer</option><option value="PENDING_INTERNAL">Status: internal</option><option value="RESOLVED">Status: resolved</option><option value="CLOSED">Status: closed</option></Select>
                </div>
              ) : <span />}
              <Button size="sm" icon={<Send size={14} />} onClick={() => send.mutate(undefined)} disabled={!body.trim()} loading={send.isPending}>Send</Button>
            </div>
          </div>
        </Card>
        <div className="space-y-4">
          <Card title="Ticket">
            <KeyVal cols={1} items={[['Status', titleCase(t.status)], ['Priority', titleCase(t.priority)], ['Channel', titleCase(t.channel)], ['SLA due', dateTime(t.sla_due_at)], ['Language', t.language ?? '—'], ...(t.trip_id ? [['Trip', <Link className="text-brand hover:underline" to={`${base}/trips/${t.trip_id}`}>Open trip</Link>] as [string, ReactNode]] : [])]} />
          </Card>
          {closed && !ops && (
            <Card title="How did we do?">
              {t.csat ? <div className="text-sm">You rated this {t.csat}/5. Thank you.</div> : (
                <div className="flex gap-1">{[1, 2, 3, 4, 5].map((n) => <button key={n} aria-label={`${n} of 5`} onClick={() => csat.mutate(n)} className="rounded p-1 text-amber-500 hover:bg-amber-50"><Star size={22} /></button>)}</div>
              )}
            </Card>
          )}
        </div>
      </div>
    </Page>
  );
}
