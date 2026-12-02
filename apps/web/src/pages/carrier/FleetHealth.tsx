import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertOctagon, CalendarClock, ClipboardCheck, HeartPulse, Plus, Wrench } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction } from '../../lib/hooks';
import { ago, dateOnly, km, money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Empty, Field, Grid, Input, Loading, Modal, Page, Progress, Select, Stat, Table, Tabs, cx } from '../../components/ui';

type Any = Record<string, any>;
const tone = (s: string) => (s === 'OVERDUE' ? 'bad' : s === 'DUE_SOON' ? 'warn' : 'good') as 'bad' | 'warn' | 'good';
const due = (p: Any) => [p.dueInKm !== null ? (p.dueInKm < 0 ? `${km(-p.dueInKm)} over` : `in ${km(p.dueInKm)}`) : null, p.dueInDays !== null ? (p.dueInDays < 0 ? `${-p.dueInDays} days late` : `in ${p.dueInDays} days`) : null].filter(Boolean).join(' · ');

export default function FleetHealth() {
  const { can } = useAuth();
  const [tab, setTab] = useState('trucks');
  const [done, setDone] = useState<Any | null>(null);
  const [newJob, setNewJob] = useState(false);
  const q = useQuery({ queryKey: ['fleet-health'], queryFn: () => api.get<Any>('/api/v1/fleet/health'), refetchInterval: 60_000 });
  if (q.isLoading) return <Loading />;
  const d = q.data!;
  const blocked = (d.vehicles as Any[]).filter((v) => v.blockers.length);
  const openJobs = (d.jobs as Any[]).filter((j) => ['OPEN', 'IN_PROGRESS'].includes(j.status));
  return (
    <Page title="Fleet health" subtitle="Preventive service by kilometres and days, the drivers' daily walk-around checks, and job cards for every defect — so trucks are fixed before they break down on the highway." actions={can('fleet:manage') && <Button icon={<Plus size={15} />} onClick={() => setNewJob(true)}>New job card</Button>}>
      {blocked.length > 0 && <div className="mb-3"><Callout tone="bad" icon={<AlertOctagon size={18} />} title={`${blocked.length} truck(s) should not be dispatched`}>{blocked.map((v) => `${v.regNo}: ${v.blockers.join(', ')}`).join(' · ')}</Callout></div>}
      <Grid cols={4}>
        <Stat label="Average health" value={`${d.summary.avgHealth}/100`} icon={<HeartPulse size={16} />} tone={d.summary.avgHealth >= 85 ? 'good' : d.summary.avgHealth >= 70 ? 'warn' : 'bad'} />
        <Stat label="Service overdue" value={d.summary.overdue} hint={`${d.summary.dueSoon} due soon`} icon={<CalendarClock size={16} />} tone={d.summary.overdue ? 'bad' : 'good'} />
        <Stat label="Open job cards" value={d.summary.openJobs} icon={<Wrench size={16} />} tone={d.summary.openJobs ? 'warn' : 'neutral'} />
        <Stat label="Checked in last 24 h" value={`${d.summary.inspectedToday} / ${d.vehicles.length}`} hint="driver walk-around" icon={<ClipboardCheck size={16} />} />
      </Grid>
      <div className="mt-4">
        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'trucks', label: 'By truck', count: d.vehicles.length }, { value: 'jobs', label: 'Job cards', count: openJobs.length }]} />
        {tab === 'trucks' && (
          <div className="fm-stagger grid gap-4 lg:grid-cols-2">
            {(d.vehicles as Any[]).map((v) => (
              <Card key={v.id} className="fm-lift" title={<span className="flex items-center gap-2">{v.regNo}{v.blockers.length > 0 && <Badge tone="bad">do not dispatch</Badge>}</span>} subtitle={`${titleCase(v.vehicleClass)} · odometer ${km(v.odometerKm)}${v.lastInspection ? ` · checked ${ago(v.lastInspection.created_at)} by ${v.lastInspection.driver ?? 'driver'}` : ' · no walk-around yet'}`} action={<div className="w-24 text-right"><div className={cx('text-lg font-bold tabular', v.health >= 85 ? 'text-green-700' : v.health >= 70 ? 'text-amber-700' : 'text-red-700')}>{v.health}</div><Progress value={v.health} tone={v.health >= 85 ? 'good' : v.health >= 70 ? 'warn' : 'bad'} /></div>}>
                <ul className="divide-y divide-line text-sm">
                  {(v.plans as Any[]).slice(0, 5).map((p) => (
                    <li key={p.id} className="flex items-center justify-between gap-2 py-1.5">
                      <div className="min-w-0"><div className="truncate">{p.critical && <span className="mr-1 inline-block h-1.5 w-1.5 rounded-full bg-critical align-middle" aria-label="safety critical" />}{p.label}</div><div className="text-xs text-ink-3">{due(p)}</div></div>
                      <div className="flex shrink-0 items-center gap-2"><Badge tone={tone(p.status)}>{titleCase(p.status)}</Badge>{can('fleet:manage') && p.status !== 'OK' && <Button size="sm" variant="ghost" onClick={() => setDone({ ...p, regNo: v.regNo, odometerKm: v.odometerKm })}>Done</Button>}</div>
                    </li>
                  ))}
                </ul>
                {v.openJobs.length > 0 && <div className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">{v.openJobs.map((j: Any) => j.title).join(' · ')}</div>}
              </Card>
            ))}
          </div>
        )}
        {tab === 'jobs' && (
          <Card padded={false}>
            <Table rows={d.jobs as Any[]} empty={<Empty icon={<Wrench />} title="No job cards" />} columns={[
              { key: 'v', header: 'Truck', render: (j) => <span className="font-medium">{j.registration_no}</span> },
              { key: 't', header: 'Job', render: (j) => <span>{j.critical && <Badge tone="bad">safety</Badge>} {j.title}</span> },
              { key: 's', header: 'From', render: (j) => titleCase(j.source) },
              { key: 'o', header: 'Opened', render: (j) => ago(j.opened_at) },
              { key: 'c', header: 'Cost', align: 'right', render: (j) => (Number(j.cost_minor) ? money(j.cost_minor) : '—') },
              { key: 'st', header: 'Status', render: (j) => <JobStatus j={j} /> },
            ]} />
          </Card>
        )}
      </div>
      {done && <DoneModal p={done} onClose={() => setDone(null)} />}
      {newJob && <NewJob vehicles={d.vehicles} onClose={() => setNewJob(false)} />}
    </Page>
  );
}

function JobStatus({ j }: { j: Any }) {
  const { can } = useAuth();
  const [closing, setClosing] = useState(false);
  const [cost, setCost] = useState('');
  const [vendor, setVendor] = useState('');
  const go = useAction((status: string) => api.patch(`/api/v1/fleet/job-cards/${j.id}`, { status, ...(status === 'DONE' ? { costMinor: Math.round(Number(cost || 0) * 100), ...(vendor ? { vendor } : {}) } : {}) }), { success: 'Job card updated', invalidate: [['fleet-health']], onSuccess: () => setClosing(false) });
  if (!['OPEN', 'IN_PROGRESS'].includes(j.status) || !can('fleet:manage')) return <Badge tone={j.status === 'DONE' ? 'good' : 'neutral'}>{titleCase(j.status)}{j.closed_at ? ` ${dateOnly(j.closed_at)}` : ''}</Badge>;
  return (
    <div className="flex items-center gap-1">
      {j.status === 'OPEN' && <Button size="sm" variant="ghost" onClick={() => go.mutate('IN_PROGRESS')}>Start</Button>}
      <Button size="sm" variant="success" onClick={() => setClosing(true)}>Fixed</Button>
      <Modal open={closing} onClose={() => setClosing(false)} title={`Close: ${j.title}`} footer={<Button loading={go.isPending} onClick={() => go.mutate('DONE')}>Mark fixed</Button>}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Cost (₹)"><Input inputMode="decimal" value={cost} onChange={(e) => setCost(e.target.value)} /></Field>
          <Field label="Workshop"><Input value={vendor} onChange={(e) => setVendor(e.target.value)} /></Field>
        </div>
      </Modal>
    </div>
  );
}

function DoneModal({ p, onClose }: { p: Any; onClose: () => void }) {
  const [f, setF] = useState({ odometerKm: String(p.odometerKm), cost: '', vendor: '' });
  const go = useAction(() => api.post(`/api/v1/fleet/service-plans/${p.id}/done`, { odometerKm: Number(f.odometerKm) || undefined, costMinor: Math.round(Number(f.cost || 0) * 100), ...(f.vendor ? { vendor: f.vendor } : {}) }), { success: 'Service recorded — next due date reset', invalidate: [['fleet-health']], onSuccess: onClose });
  return (
    <Modal open onClose={onClose} title={`${p.regNo}: ${p.label}`} footer={<Button loading={go.isPending} onClick={() => go.mutate(undefined)}>Record service</Button>}>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Odometer (km)"><Input inputMode="numeric" value={f.odometerKm} onChange={(e) => setF({ ...f, odometerKm: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Cost (₹)"><Input inputMode="decimal" value={f.cost} onChange={(e) => setF({ ...f, cost: e.target.value })} /></Field>
        <Field label="Workshop"><Input value={f.vendor} onChange={(e) => setF({ ...f, vendor: e.target.value })} /></Field>
      </div>
      <p className="mt-3 text-xs text-ink-3">Interval: {[p.everyKm ? `every ${km(p.everyKm)}` : null, p.everyDays ? `every ${p.everyDays} days` : null].filter(Boolean).join(' or ')} — defaults, adjust to your manufacturer's service manual.</p>
    </Modal>
  );
}

function NewJob({ vehicles, onClose }: { vehicles: Any[]; onClose: () => void }) {
  const [f, setF] = useState({ vehicleId: vehicles[0]?.id ?? '', title: '', critical: false });
  const go = useAction(() => api.post('/api/v1/fleet/job-cards', f), { success: 'Job card opened', invalidate: [['fleet-health']], onSuccess: onClose });
  return (
    <Modal open onClose={onClose} title="New job card" footer={<Button loading={go.isPending} disabled={f.title.trim().length < 3} onClick={() => go.mutate(undefined)}>Open job card</Button>}>
      <div className="space-y-3">
        <Field label="Truck"><Select value={f.vehicleId} onChange={(e) => setF({ ...f, vehicleId: e.target.value })}>{vehicles.map((v) => <option key={v.id} value={v.id}>{v.regNo}</option>)}</Select></Field>
        <Field label="What needs fixing"><Input value={f.title} onChange={(e) => setF({ ...f, title: e.target.value })} placeholder="Left indicator not working" /></Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.critical} onChange={(e) => setF({ ...f, critical: e.target.checked })} /> Safety critical — do not dispatch until fixed</label>
      </div>
    </Modal>
  );
}
