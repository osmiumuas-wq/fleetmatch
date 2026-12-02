import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Clock, FileWarning, Radar, Siren, Truck, WifiOff } from 'lucide-react';
import { api } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { ago, dateTime, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Empty, Field, Grade, Grid, Loading, Modal, Page, Select, Severity, Stat, StatePill, Table, Tabs, Textarea } from '../../components/ui';
import { MapView } from '../../components/map';
import { HBars } from '../../components/charts';

type Any = Record<string, any>;

export default function Tower() {
  const nav = useNavigate();
  const [tab, setTab] = useState('exceptions');
  const [resolveEx, setResolveEx] = useState<Any | null>(null);
  const [resolveEv, setResolveEv] = useState<Any | null>(null);
  const q = useQuery({ queryKey: ['tower'], queryFn: () => api.get<Any>('/api/v1/ops/tower'), refetchInterval: 15_000 });
  const ackSos = useAction((a: { id: string; resolve: boolean }) => api.post(`/api/v1/ops/sos/${a.id}/acknowledge`, { resolve: a.resolve }), { success: 'SOS updated', invalidate: [['tower']] });
  const ackEx = useAction((id: string) => api.post(`/api/v1/exceptions/${id}/acknowledge`), { success: 'Acknowledged', invalidate: [['tower']] });
  if (q.isLoading) return <Loading />;
  const d = q.data!;
  const k = d.kpi;
  const trip = (id: string) => nav(`/app/ops/trips/${id}`);
  const atRisk = new Set((d.exceptions as Any[]).filter((e) => e.severity === 'CRITICAL' || e.severity === 'HIGH').map((e) => e.trip_id));
  return (
    <Page title="Control tower" subtitle="Every live trip on the network, exceptions ranked by severity, and the queues that need a human.">
      {(d.sos as Any[]).length > 0 && (
        <div className="mb-4 space-y-2">
          {(d.sos as Any[]).map((s) => (
            <Callout key={s.id} tone="bad" icon={<Siren size={18} />} title={`SOS · ${titleCase(s.kind)} · ${s.driver} (${s.fleet})`}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>Raised {ago(s.created_at)}{s.lat ? ` at ${Number(s.lat).toFixed(4)}, ${Number(s.lon).toFixed(4)}` : ''} · status {s.status.toLowerCase()}</span>
                <span className="flex gap-2">
                  {s.status === 'OPEN' && <Button size="sm" variant="danger" onClick={() => ackSos.mutate({ id: s.id, resolve: false })}>Acknowledge</Button>}
                  <Button size="sm" variant="secondary" onClick={() => ackSos.mutate({ id: s.id, resolve: true })}>Mark resolved</Button>
                </span>
              </div>
            </Callout>
          ))}
        </div>
      )}
      <Grid cols={5}>
        <Stat label="Active trips" value={k.active} icon={<Truck size={16} />} tone="brand" />
        <Stat label="In transit" value={k.in_transit} icon={<Radar size={16} />} />
        <Stat label="ETA at risk" value={k.at_risk} hint="ETA > plan + 1 h" icon={<Clock size={16} />} tone={k.at_risk ? 'warn' : 'neutral'} />
        <Stat label="GPS gaps" value={k.gps_gaps} hint="No ping for 2 h" icon={<WifiOff size={16} />} tone={k.gps_gaps ? 'warn' : 'neutral'} />
        <Stat label="Delivered (24 h)" value={k.delivered_24h} icon={<CheckCircle2 size={16} />} tone="good" />
      </Grid>
      <div className="mt-4 grid gap-4 xl:grid-cols-3">
        <div className="xl:col-span-2">
          <MapView height={400} markers={(d.positions as Any[]).map((p) => ({ id: p.id, lat: p.lat, lon: p.lon, kind: 'truck' as const, pulse: atRisk.has(p.id), color: atRisk.has(p.id) || p.risk_level === 'HIGH' ? '#d03b3b' : p.state === 'IN_TRANSIT' ? '#2a78d6' : '#64748b', label: `${p.ref} · ${p.carrier} · ${p.origin_name} → ${p.dest_name}`, onClick: () => trip(p.id) }))} />
        </div>
        <Card title="Trips by state">
          <HBars data={(d.byState as Any[]).sort((a, b) => b.n - a.n).map((s) => ({ label: <StatePill state={s.state} />, value: s.n }))} />
        </Card>
      </div>
      <div className="mt-4">
        <Tabs value={tab} onChange={setTab} tabs={[
          { value: 'exceptions', label: 'Exceptions', count: d.exceptions.length },
          { value: 'quarantine', label: 'E1 quarantine', count: d.quarantine.length },
          { value: 'holds', label: 'Compliance & EWB holds', count: d.holds.length },
          { value: 'pod', label: 'Proof-of-delivery ageing', count: d.podAging.length },
        ]} />
        {tab === 'exceptions' && (
          <Card padded={false}>
            <Table rows={d.exceptions} empty={<Empty icon={<CheckCircle2 />} title="No open exceptions" />} columns={[
              { key: 's', header: 'Severity', render: (e: Any) => <Severity level={e.severity} /> },
              { key: 't', header: 'Exception', render: (e: Any) => <div><div className="font-medium">{e.title}</div><div className="text-xs text-ink-3">{titleCase(e.kind)}{e.reason ? ` · ${titleCase(e.reason)}` : ''}{e.penalty_exempt ? ' · penalty-exempt' : ''}</div></div> },
              { key: 'r', header: 'Trip', render: (e: Any) => <button className="text-brand hover:underline" onClick={() => trip(e.trip_id)}>{e.trip_ref}</button> },
              { key: 'c', header: 'Carrier', render: (e: Any) => e.carrier },
              { key: 'o', header: 'Opened', render: (e: Any) => ago(e.opened_at) },
              { key: 'st', header: 'Status', render: (e: Any) => <Badge tone={e.status === 'OPEN' ? 'warn' : 'info'}>{e.status.toLowerCase()}</Badge> },
              { key: 'a', header: '', align: 'right', render: (e: Any) => <span className="flex justify-end gap-1.5">{e.status === 'OPEN' && <Button size="sm" variant="secondary" onClick={() => ackEx.mutate(e.id)}>Acknowledge</Button>}<Button size="sm" onClick={() => setResolveEx(e)}>Resolve</Button></span> },
            ]} />
          </Card>
        )}
        {tab === 'quarantine' && (
          <Card padded={false} subtitle="Evidence that failed signature, chain or clock checks. It never drives the trip until a human resolves it.">
            <Table rows={d.quarantine} empty={<Empty icon={<CheckCircle2 />} title="Nothing quarantined" />} columns={[
              { key: 'r', header: 'Trip', render: (e: Any) => <button className="text-brand hover:underline" onClick={() => trip(e.trip_id)}>{e.trip_ref}</button> },
              { key: 'e', header: 'Event', render: (e: Any) => `${titleCase(e.event_type)} · session ${e.device_session_seq} #${e.seq}` },
              { key: 'q', header: 'Reason', render: (e: Any) => <Badge tone="bad">{titleCase(e.quarantine_reason)}</Badge> },
              { key: 'm', header: 'Media', render: (e: Any) => (e.media_file_id ? <a className="text-xs text-brand hover:underline" href={`/api/v1/files/${e.media_file_id}`} target="_blank" rel="noreferrer">photo</a> : '—') },
              { key: 'w', header: 'Received', render: (e: Any) => ago(e.received_at) },
              { key: 'a', header: '', align: 'right', render: (e: Any) => <Button size="sm" onClick={() => setResolveEv(e)}>Review</Button> },
            ]} />
          </Card>
        )}
        {tab === 'holds' && (
          <Card padded={false} subtitle="Trips that may not leave the gate (P3): missing clearance or no active e-way bill.">
            <Table rows={d.holds} onRowClick={(t: Any) => trip(t.id)} empty={<Empty icon={<CheckCircle2 />} title="No holds" />} columns={[
              { key: 'r', header: 'Trip', render: (t: Any) => t.ref },
              { key: 'c', header: 'Carrier', render: (t: Any) => t.carrier },
              { key: 's', header: 'State', render: (t: Any) => <StatePill state={t.state} /> },
              { key: 'cl', header: 'Clearance', render: (t: Any) => <StatePill state={t.clearance_status} /> },
              { key: 'e', header: 'E-way bill', render: (t: Any) => <StatePill state={t.ewb_status} /> },
              { key: 'p', header: 'Pickup', render: (t: Any) => dateTime(t.planned_pickup_at) },
            ]} />
          </Card>
        )}
        {tab === 'pod' && (
          <Card padded={false} subtitle="Delivered trips without E4/E5 proof cannot settle. Chase the consignee confirmation.">
            <Table rows={d.podAging} onRowClick={(t: Any) => trip(t.id)} empty={<Empty icon={<FileWarning />} title="All deliveries proven" />} columns={[
              { key: 'r', header: 'Trip', render: (t: Any) => t.ref },
              { key: 'd', header: 'Delivered', render: (t: Any) => <span className="flex items-center gap-1">{new Date(t.delivered_at).getTime() < Date.now() - 48 * 3600_000 && <AlertTriangle size={13} className="text-amber-600" aria-hidden />}{ago(t.delivered_at)}</span> },
              { key: 'g', header: 'Proof grade', render: (t: Any) => <Grade grade={t.pod_grade} /> },
            ]} />
          </Card>
        )}
      </div>
      <ResolveException ex={resolveEx} onClose={() => setResolveEx(null)} />
      <ResolveEvidence ev={resolveEv} onClose={() => setResolveEv(null)} />
    </Page>
  );
}

function ResolveException({ ex, onClose }: { ex: Any | null; onClose: () => void }) {
  const [text, setText] = useState('');
  const act = useAction(() => api.post(`/api/v1/exceptions/${ex!.id}/resolve`, { resolution: text }), { success: 'Exception resolved', invalidate: [['tower']], onSuccess: () => { setText(''); onClose(); } });
  return (
    <Modal open={!!ex} onClose={onClose} title={`Resolve: ${ex?.title ?? ''}`} footer={<Button onClick={() => act.mutate(undefined)} disabled={text.length < 3} loading={act.isPending}>Resolve</Button>}>
      <Field label="What was done"><Textarea rows={3} value={text} onChange={(e) => setText(e.target.value)} /></Field>
    </Modal>
  );
}

function ResolveEvidence({ ev, onClose }: { ev: Any | null; onClose: () => void }) {
  const [resolution, setResolution] = useState('ACCEPTED_AFTER_REVIEW');
  const [note, setNote] = useState('');
  const act = useAction(() => api.post(`/api/v1/evidence/${ev!.id}/resolve`, { resolution, note }), { success: 'Quarantine resolved', invalidate: [['tower']], onSuccess: () => { setNote(''); onClose(); } });
  return (
    <Modal open={!!ev} onClose={onClose} title="Review quarantined evidence" footer={<Button onClick={() => act.mutate(undefined)} disabled={note.length < 3} loading={act.isPending}>Record decision</Button>}>
      <Callout tone="warn">Reason: {titleCase(ev?.quarantine_reason)}. The original entry stays in the chain; your decision is appended as a separate, audited resolution.</Callout>
      <div className="mt-3 space-y-3">
        <Field label="Decision"><Select value={resolution} onChange={(e) => setResolution(e.target.value)}><option value="ACCEPTED_AFTER_REVIEW">Accept after review</option><option value="RECAPTURED">Driver re-captured it</option><option value="REJECTED">Reject</option></Select></Field>
        <Field label="Note"><Textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}
