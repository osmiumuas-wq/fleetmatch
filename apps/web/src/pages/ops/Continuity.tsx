import { useQuery } from '@tanstack/react-query';
import { Activity, CheckCircle2, ShieldAlert, Zap } from 'lucide-react';
import { api } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { ago, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Empty, Loading, Page, Table } from '../../components/ui';

type Any = Record<string, any>;

const FAULT_LABEL: Record<string, string> = {
  ULIP_504: 'Vehicle/driver registries time out (ULIP 504)',
  GSP_503: 'GST provider unavailable (GSP 503)',
  EWB_5002: 'E-way bill Part-B rejected (NIC 5002)',
  PA_PAYOUT_FAIL: 'Bank payouts failing',
  MAPS_DOWN: 'Maps provider down',
  FASTAG_DOWN: 'FASTag issuer bank unavailable',
  ICEGATE_DOWN: 'ICEGATE customs EDI unavailable',
  LDB_DOWN: 'Container tracking (LDB) unavailable',
  PARIVAHAN_DOWN: 'Parivahan e-challan lookup unavailable',
};

export default function Continuity() {
  const q = useQuery({ queryKey: ['continuity'], queryFn: () => api.get<Any>('/api/v1/ops/continuity'), refetchInterval: 15_000 });
  const jobs = useQuery({ queryKey: ['ops-jobs'], queryFn: () => api.get<Any>('/api/v1/ops/jobs'), refetchInterval: 15_000 });
  const flags = useQuery({ queryKey: ['flags'], queryFn: () => api.get<Any[]>('/api/v1/ops/flags') });
  const fault = useAction((a: { fault: string; enabled: boolean }) => api.post('/api/v1/ops/continuity/faults', a), { success: 'Fault injection updated', invalidate: [['continuity']] });
  const flag = useAction((a: { key: string; enabled: boolean }) => api.post(`/api/v1/ops/flags/${a.key}`, { enabled: a.enabled }), { success: 'Flag updated', invalidate: [['flags']] });
  if (q.isLoading) return <Loading />;
  const d = q.data!;
  const active = new Set<string>(d.faults);
  return (
    <Page title="Business continuity" subtitle="Provider health, background jobs and game-day drills. Every external dependency has a degraded mode that keeps freight moving without bypassing a legal gate.">
      {active.size > 0 && <div className="mb-4"><Callout tone="warn" icon={<Zap size={18} />} title={`${active.size} fault(s) injected`}>Drill in progress: {[...active].map((f) => FAULT_LABEL[f] ?? f).join(', ')}. Turn them off when the drill ends.</Callout></div>}
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="Providers" padded={false}>
          <Table rows={d.providers} columns={[
            { key: 'p', header: 'Provider', render: (p: Any) => p.provider },
            { key: 's', header: 'Status', render: (p: Any) => <Badge tone={p.status === 'UP' ? 'good' : p.status === 'DEGRADED' ? 'warn' : 'bad'} icon={p.status === 'UP' ? <CheckCircle2 size={12} /> : <ShieldAlert size={12} />}>{p.status.toLowerCase()}</Badge> },
            { key: 'd', header: 'Detail', render: (p: Any) => <span className="text-xs text-ink-3">{p.detail ?? ''}</span> },
          ]} />
        </Card>
        <Card title="Game-day fault injection" subtitle={d.availableFaults.length ? 'Simulate an outage to rehearse the degraded mode. Disabled in production.' : 'Fault injection is disabled in production.'} padded={false}>
          {d.availableFaults.length ? (
            <ul className="divide-y divide-line">
              {(d.availableFaults as string[]).map((f) => (
                <li key={f} className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm">
                  <span>{FAULT_LABEL[f] ?? f}</span>
                  <Button size="sm" variant={active.has(f) ? 'danger' : 'secondary'} onClick={() => fault.mutate({ fault: f, enabled: !active.has(f) })}>{active.has(f) ? 'Stop drill' : 'Inject'}</Button>
                </li>
              ))}
            </ul>
          ) : <Empty title="Not available" />}
        </Card>
      </div>
      <Card title="Degraded modes" className="mt-4" padded={false}>
        <Table rows={d.degradedModes} columns={[{ key: 'w', header: 'When', render: (m: Any) => <span className="font-medium">{m.when}</span> }, { key: 'f', header: 'What the platform does', render: (m: Any) => m.fallback }]} />
      </Card>
      <div className="mt-4 grid gap-4 xl:grid-cols-2">
        <Card title="Scheduled tasks" padded={false}>
          {jobs.isLoading ? <Loading /> : <Table rows={jobs.data?.tasks ?? []} dense empty={<Empty icon={<Activity />} title="Workers not running in this process" />} columns={[
            { key: 'n', header: 'Task', render: (t: Any) => t.name },
            { key: 'e', header: 'Every', align: 'right', render: (t: Any) => `${Math.round(t.everyMs / 60000) || '<1'} min` },
            { key: 'l', header: 'Last run', render: (t: Any) => ago(t.lastRunAt) },
            { key: 's', header: 'Result', render: (t: Any) => (t.lastRunAt ? <Badge tone={t.lastOk ? 'good' : 'bad'}>{t.lastOk ? 'ok' : t.lastError ?? 'failed'}</Badge> : '—') },
          ]} />}
        </Card>
        <Card title="Registry checks (24 h)" padded={false}>
          <Table rows={d.checks} dense empty={<Empty title="No checks" />} columns={[{ key: 'c', header: 'Check', render: (c: Any) => titleCase(c.check_name) }, { key: 'p', header: 'Provider', render: (c: Any) => c.provider }, { key: 'o', header: 'Outcome', render: (c: Any) => titleCase(c.outcome) }, { key: 'n', header: 'Calls', align: 'right', render: (c: Any) => c.n }, { key: 'm', header: 'Avg ms', align: 'right', render: (c: Any) => c.avg_ms }]} />
        </Card>
        <Card title="Job queues & outbox" padded={false}>
          <Table rows={[...(jobs.data?.jobs ?? []).map((j: Any) => ({ ...j, src: 'job' })), ...(jobs.data?.outbox ?? []).map((o: Any) => ({ ...o, queue: o.event_type, src: 'event' }))]} dense empty={<Empty title="Queues empty" />} columns={[
            { key: 'q', header: 'Queue / event', render: (j: Any) => <span className="font-mono text-xs">{j.queue}</span> },
            { key: 't', header: 'Kind', render: (j: Any) => j.src },
            { key: 's', header: 'Status', render: (j: Any) => <Badge tone={j.status === 'FAILED' || j.status === 'DEAD' ? 'bad' : j.status === 'DONE' || j.status === 'PUBLISHED' ? 'good' : 'neutral'}>{j.status.toLowerCase()}</Badge> },
            { key: 'n', header: 'Count', align: 'right', render: (j: Any) => j.n },
          ]} />
        </Card>
        <Card title="Feature flags" padded={false}>
          <Table rows={flags.data ?? []} dense empty={<Empty title="No flags" />} columns={[
            { key: 'k', header: 'Flag', render: (f: Any) => <div><div className="font-mono text-xs">{f.key}</div><div className="text-xs text-ink-3">{f.description}</div></div> },
            { key: 'e', header: '', align: 'right', render: (f: Any) => <Button size="sm" variant={f.enabled ? 'success' : 'secondary'} onClick={() => flag.mutate({ key: f.key, enabled: !f.enabled })}>{f.enabled ? 'On' : 'Off'}</Button> },
          ]} />
        </Card>
      </div>
    </Page>
  );
}
