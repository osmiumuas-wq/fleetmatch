import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ClipboardCheck, Lock, Radio, ShieldAlert, Siren } from 'lucide-react';
import { api } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { ago, dateTime } from '../../lib/format';
import { Badge, Button, Card, Empty, Loading, Page, Progress, StatePill, Table } from '../../components/ui';

type Any = Record<string, any>;

// Dispatcher workbench (S08): Red Legal Holds, compliance holds, proxy (Mode B) trips and exceptions in one queue.
export default function Dispatch() {
  const nav = useNavigate();
  const trips = useQuery({ queryKey: ['trips', 'active'], queryFn: () => api.get<Any[]>('/api/v1/trips?active=true&limit=200'), refetchInterval: 10_000 });
  const partB = useAction((id: string) => api.post<Any>(`/api/v1/trips/${id}/ewb/part-b`), { success: (r: Any) => (r.status === 'ACTIVE' ? 'Part-B active — vehicle may leave the gate' : `Part-B failed: ${r.errorCode}`), invalidate: [['trips']] });
  const recheck = useAction((id: string) => api.post<Any>(`/api/v1/trips/${id}/compliance/recheck`), { success: (r: Any) => `Clearance ${r.status}${r.reasons?.length ? `: ${r.reasons.join(', ')}` : ''}`, invalidate: [['trips']] });
  if (trips.isLoading) return <Loading />;
  const all = trips.data ?? [];
  const redHolds = all.filter((t) => t.ewb_status !== 'NOT_REQUIRED' && t.ewb_status !== 'ACTIVE' && ['DISPATCH_CLEARED', 'EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING'].includes(t.state));
  const compliance = all.filter((t) => ['COMPLIANCE_HOLD', 'AWARDED_PENDING_COMPLIANCE'].includes(t.state));
  const proxy = all.filter((t) => t.execution_mode === 'B');
  const exceptions = all.filter((t) => t.open_exceptions > 0);
  const gps = all.filter((t) => t.state === 'IN_TRANSIT' && t.last_ping_at && Date.now() - new Date(t.last_ping_at).getTime() > 2 * 3600_000);
  return (
    <Page title="Dispatcher workbench" subtitle="Everything that needs a human, sorted by urgency. Resolve most items in two clicks.">
      <div className="space-y-4">
        <Card title={<span className="flex items-center gap-2"><Lock size={16} className="text-critical" /> Red Legal Holds — e-way bill Part-B pending</span>} subtitle="The truck cannot gate-out until Part-B binds the vehicle. Drivers in dead zones rely on you for this." padded={false}>
          <Table rows={redHolds} empty={<Empty title="No legal holds" />} columns={[
            { key: 'r', header: 'Trip', render: (t) => <button className="font-medium text-brand hover:underline" onClick={() => nav(`/app/carrier/trips/${t.id}`)}>{t.ref}</button> },
            { key: 'v', header: 'Vehicle', render: (t) => t.registration_no },
            { key: 'l', header: 'Lane', render: (t) => `${t.origin_name} → ${t.dest_name}` },
            { key: 's', header: 'Status', render: (t) => <StatePill state={t.state} /> },
            { key: 'a', header: '', align: 'right', render: (t) => <Button size="sm" variant="danger" icon={<Lock size={14} />} onClick={() => partB.mutate(t.id)} loading={partB.isPending && partB.variables === t.id}>Update Part-B</Button> },
          ]} />
        </Card>
        <div className="grid gap-4 xl:grid-cols-2">
          <Card title={<span className="flex items-center gap-2"><ShieldAlert size={16} className="text-amber-600" /> Compliance</span>} subtitle="Awaiting registry checks or blocked by an expired document" padded={false}>
            <Table rows={compliance} empty={<Empty title="All trips cleared" />} columns={[
              { key: 'r', header: 'Trip', render: (t) => <button className="font-medium text-brand hover:underline" onClick={() => nav(`/app/carrier/trips/${t.id}`)}>{t.ref}</button> },
              { key: 'c', header: 'Clearance', render: (t) => <StatePill state={t.clearance_status} /> },
              { key: 'p', header: 'Pickup', render: (t) => dateTime(t.planned_pickup_at) },
              { key: 'a', header: '', align: 'right', render: (t) => <Button size="sm" variant="secondary" icon={<ClipboardCheck size={14} />} onClick={() => recheck.mutate(t.id)}>Re-check</Button> },
            ]} />
          </Card>
          <Card title={<span className="flex items-center gap-2"><AlertTriangle size={16} className="text-amber-600" /> Open exceptions</span>} padded={false}>
            <Table rows={exceptions} empty={<Empty title="No exceptions" />} onRowClick={(t) => nav(`/app/carrier/trips/${t.id}`)} columns={[
              { key: 'r', header: 'Trip', render: (t) => <span className="font-medium">{t.ref}</span> },
              { key: 's', header: 'Status', render: (t) => <StatePill state={t.state} /> },
              { key: 'n', header: 'Open', render: (t) => <Badge tone="warn">{t.open_exceptions}</Badge> },
              { key: 'k', header: 'Risk', render: (t) => <Badge tone={t.risk_level === 'HIGH' ? 'bad' : 'warn'}>{t.risk_level.toLowerCase()}</Badge> },
            ]} />
          </Card>
        </div>
        <div className="grid gap-4 xl:grid-cols-2">
          <Card title={<span className="flex items-center gap-2"><Radio size={16} className="text-brand" /> Proxy trips (Mode B)</span>} subtitle="Drivers without the app: update milestones on their behalf from the trip page" padded={false}>
            <Table rows={proxy} empty={<Empty title="No proxy trips" />} onRowClick={(t) => nav(`/app/carrier/trips/${t.id}`)} columns={[{ key: 'r', header: 'Trip', render: (t) => t.ref }, { key: 's', header: 'Status', render: (t) => <StatePill state={t.state} /> }, { key: 'p', header: 'Progress', render: (t) => <div className="w-24"><Progress value={Number(t.progress_pct)} /></div> }]} />
          </Card>
          <Card title={<span className="flex items-center gap-2"><Siren size={16} className="text-critical" /> Location gaps</span>} subtitle="In transit with no position for 2+ hours (dead zone or phone off)" padded={false}>
            <Table rows={gps} empty={<Empty title="All trucks reporting" />} onRowClick={(t) => nav(`/app/carrier/trips/${t.id}`)} columns={[{ key: 'r', header: 'Trip', render: (t) => t.ref }, { key: 'v', header: 'Vehicle', render: (t) => t.registration_no }, { key: 'l', header: 'Last ping', render: (t) => ago(t.last_ping_at) }]} />
          </Card>
        </div>
      </div>
    </Page>
  );
}
