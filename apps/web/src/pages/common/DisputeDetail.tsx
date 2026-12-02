import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Send } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction, useBase } from '../../lib/hooks';
import { ago, dateTime, money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Field, Grade, Input, KeyVal, Loading, Page, Select, StatePill, Textarea, cx } from '../../components/ui';

type Any = Record<string, any>;

export default function DisputeDetail() {
  const { id } = useParams();
  const base = useBase();
  const { me } = useAuth();
  const q = useQuery({ queryKey: ['dispute', id], queryFn: () => api.get<Any>(`/api/v1/disputes/${id}`), refetchInterval: 20_000 });
  const [msg, setMsg] = useState('');
  const [internal, setInternal] = useState(false);
  const [outcome, setOutcome] = useState('IN_FAVOUR_RAISER');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const send = useAction(() => api.post(`/api/v1/disputes/${id}/messages`, { body: msg, internal }), { success: 'Message sent', invalidate: [['dispute', id]], onSuccess: () => setMsg('') });
  const resolve = useAction(() => api.post<Any>(`/api/v1/disputes/${id}/resolve`, { outcome, amountMinor: amount ? Math.round(Number(amount) * 100) : undefined, note }), { success: (r: Any) => `Resolved · ${money(r.amountMinor)} adjusted through differential memos`, invalidate: [['dispute', id], ['disputes']] });
  const withdraw = useAction(() => api.post(`/api/v1/disputes/${id}/withdraw`), { success: 'Dispute withdrawn; payout released', invalidate: [['dispute', id]] });
  if (q.isLoading) return <Loading />;
  const d = q.data!;
  const open = ['OPEN', 'UNDER_REVIEW', 'AWAITING_INFO'].includes(d.status);
  return (
    <Page back={<Link to={`${base}/disputes`} className="mb-3 inline-flex items-center gap-1 text-sm text-ink-3 hover:text-ink"><ArrowLeft size={15} /> Disputes</Link>} title={<span className="flex items-center gap-2">{d.ref} <StatePill state={d.status} /></span>} subtitle={<span>{titleCase(d.type)} on trip <Link className="text-brand hover:underline" to={`${base}/trips/${d.trip_id}`}>{d.trip_ref}</Link> · raised {ago(d.created_at)}</span>} actions={open && d.raised_by_org_id === me?.org.id && <Button variant="secondary" onClick={() => withdraw.mutate(undefined)}>Withdraw</Button>}>
      <div className="grid gap-4 xl:grid-cols-3">
        <div className="space-y-4 xl:col-span-2">
          <Card title="Conversation" padded={false}>
            <ul className="space-y-3 p-4">
              {(d.messages as Any[]).map((m) => (
                <li key={m.id} className={cx('rounded-xl p-3 text-sm', m.internal ? 'border border-dashed border-amber-300 bg-amber-50' : m.author_org_id === me?.org.id ? 'ml-8 bg-sky-50' : 'mr-8 bg-slate-50')}>
                  <div className="mb-1 flex items-center gap-2 text-xs text-ink-3"><span className="font-medium text-ink-2">{m.author_org}</span>{m.internal && <Badge tone="warn">internal note</Badge>}<span>{dateTime(m.created_at)}</span></div>
                  <div className="whitespace-pre-wrap">{m.body}</div>
                </li>
              ))}
            </ul>
            {open && (
              <div className="border-t border-line p-4">
                <Textarea rows={2} value={msg} onChange={(e) => setMsg(e.target.value)} placeholder="Add information, photos references or a response…" />
                <div className="mt-2 flex items-center justify-between">
                  {me?.isPlatform ? <label className="flex items-center gap-2 text-xs"><input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} /> Internal note (ops only)</label> : <span />}
                  <Button size="sm" icon={<Send size={14} />} onClick={() => send.mutate(undefined)} disabled={msg.length < 2} loading={send.isPending}>Send</Button>
                </div>
              </div>
            )}
          </Card>
          <Card title="Evidence chain for this trip" padded={false}>
            <ul className="divide-y divide-line">
              {(d.evidence as Any[]).map((e) => (
                <li key={e.id} className="flex items-center justify-between gap-2 px-4 py-2 text-sm"><span>{titleCase(e.event_type)} <span className="text-xs text-ink-3">· {titleCase(e.source)} · {dateTime(e.created_utc)}</span></span><span className="flex items-center gap-2">{e.media_file_id && <a className="text-xs text-brand hover:underline" target="_blank" rel="noreferrer" href={`/api/v1/files/${e.media_file_id}`}>photo</a>}<Grade grade={e.grade} /></span></li>
              ))}
            </ul>
          </Card>
        </div>
        <div className="space-y-4">
          <Card title="Case">
            <KeyVal cols={1} items={[['Raised by', d.raised_by_org_id === me?.org.id ? 'You' : 'Counterparty'], ['Claimed', money(d.claimed_minor)], ['Held from payout', money(d.held_minor)], ['SLA due', dateTime(d.sla_due_at)], ['Delivery proof', <Grade grade={d.pod_grade} />], ['Consignee outcome', d.delivery_outcome?.outcome ? `${d.delivery_outcome.outcome}${d.delivery_outcome.shortPackages ? ` · short ${d.delivery_outcome.shortPackages}` : ''}` : '—'], ...(d.resolution ? [['Resolution', `${titleCase(d.resolution)} · ${money(d.resolved_minor)}`] as [string, string]] : [])]} />
          </Card>
          {me?.isPlatform && open && (
            <Card title="Resolve (operations)">
              <div className="space-y-3">
                <Field label="Outcome"><Select value={outcome} onChange={(e) => setOutcome(e.target.value)}><option value="IN_FAVOUR_RAISER">In favour of the raiser</option><option value="SPLIT">Split</option><option value="IN_FAVOUR_RESPONDENT">In favour of the respondent</option><option value="REJECTED">Reject</option></Select></Field>
                {outcome === 'SPLIT' && <Field label="Amount (₹)"><Input type="number" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>}
                <Field label="Reasoning (shared with both parties)"><Textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
                <Callout tone="info">Resolution posts differential amendments on both commercial legs and corrected tax documents — the original records are never edited.</Callout>
                <Button className="w-full" onClick={() => resolve.mutate(undefined)} disabled={note.length < 5} loading={resolve.isPending}>Resolve dispute</Button>
              </div>
            </Card>
          )}
        </div>
      </div>
    </Page>
  );
}
