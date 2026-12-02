import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link2, ShieldAlert, ShieldCheck } from 'lucide-react';
import { api } from '../../lib/api';
import { dateTime } from '../../lib/format';
import { Button, Callout, Card, Empty, Input, Loading, Modal, Page, Table } from '../../components/ui';

type Any = Record<string, any>;

export default function AuditLog() {
  const [q, setQ] = useState('');
  const [page, setPage] = useState(0);
  const [sel, setSel] = useState<Any | null>(null);
  const r = useQuery({ queryKey: ['ops-audit', q, page], queryFn: () => api.get<Any>(`/api/v1/ops/audit?limit=100&offset=${page * 100}${q ? `&q=${encodeURIComponent(q)}` : ''}`) });
  const v = r.data?.verification;
  return (
    <Page title="Audit log" subtitle="Append-only and hash-chained: each entry commits to the previous one, so any edit or deletion breaks the chain and is detected.">
      {v && (
        <div className="mb-4">
          {v.first_broken === null
            ? <Callout tone="good" icon={<ShieldCheck size={18} />} title="Chain intact">{Number(v.checked).toLocaleString('en-IN')} entries re-hashed and verified just now.</Callout>
            : <Callout tone="bad" icon={<ShieldAlert size={18} />} title="Chain broken">Verification failed at entry #{v.first_broken}. Treat this as a security incident.</Callout>}
        </div>
      )}
      <Card padded={false} title="Entries" action={<Input className="w-56" placeholder="Filter by action, e.g. payout" value={q} onChange={(e) => { setQ(e.target.value); setPage(0); }} />}>
        {r.isLoading ? <Loading /> : (
          <>
            <Table rows={r.data?.entries ?? []} dense onRowClick={setSel} rowKey={(e) => String(e.seq)} empty={<Empty title="No entries" />} columns={[
              { key: 's', header: '#', align: 'right', render: (e: Any) => <span className="font-mono text-xs">{e.seq}</span> },
              { key: 'w', header: 'When', render: (e: Any) => dateTime(e.at, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' }) },
              { key: 'a', header: 'Action', render: (e: Any) => <span className="font-mono text-xs">{e.action}</span> },
              { key: 'o', header: 'Actor', render: (e: Any) => <span className="text-xs">{e.org_name ?? e.actor_type ?? 'system'}</span> },
              { key: 'e', header: 'Entity', render: (e: Any) => <span className="text-xs">{e.entity_type ? `${e.entity_type} ${String(e.entity_id ?? '').slice(0, 8)}` : '—'}</span> },
              { key: 'm', header: 'Summary', render: (e: Any) => <span className="text-xs">{e.summary ?? ''}</span> },
              { key: 'h', header: 'Hash', render: (e: Any) => <span className="font-mono text-[11px] text-ink-3">{e.hash.slice(0, 12)}…</span> },
            ]} />
            <div className="flex items-center justify-between border-t border-line px-4 py-2 text-sm">
              <Button size="sm" variant="secondary" disabled={page === 0} onClick={() => setPage(page - 1)}>Newer</Button>
              <span className="text-ink-3">Page {page + 1}</span>
              <Button size="sm" variant="secondary" disabled={(r.data?.entries ?? []).length < 100} onClick={() => setPage(page + 1)}>Older</Button>
            </div>
          </>
        )}
      </Card>
      <Modal open={!!sel} onClose={() => setSel(null)} title={`Entry #${sel?.seq ?? ''}`} wide>
        {sel && (
          <div className="space-y-3 text-sm">
            <div className="font-mono text-xs">{sel.action}</div>
            <div className="flex items-start gap-2 rounded-lg bg-slate-50 p-3 font-mono text-[11px] break-all"><Link2 size={14} className="mt-0.5 shrink-0 text-ink-3" aria-hidden /><div>prev {sel.prev_hash}<br />hash {sel.hash}</div></div>
            <pre className="scroll-thin max-h-72 overflow-auto rounded-lg bg-slate-50 p-3 text-xs">{JSON.stringify(sel.data, null, 2)}</pre>
          </div>
        )}
      </Modal>
    </Page>
  );
}
