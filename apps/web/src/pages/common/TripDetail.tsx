import { useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, ArrowLeft, CheckCircle2, ClipboardCheck, Copy, FileText, Fuel, Gavel, Hand, Link2, Lock, MapPin, PackageCheck, Route, ShieldAlert, Star, Truck, UserRoundCog, Wrench } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction, useBase } from '../../lib/hooks';
import { ago, dateTime, duration, kg, km, money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Empty, ErrorState, Field, Grade, Input, KeyVal, Loading, Modal, Page, Progress, Select, Severity, StatePill, Tabs, Textarea, cx } from '../../components/ui';
import { MapView } from '../../components/map';
import { PaperworkPanel } from '../../components/paperwork';
import { DockBooking, HonestEta } from '../../components/routeplan';
import { ColdChainPanel } from '../../components/coldchain';

type Any = Record<string, any>;

export default function TripDetail() {
  const { id } = useParams();
  const base = useBase();
  const { can, me } = useAuth();
  const [tab, setTab] = useState('overview');
  const q = useQuery({ queryKey: ['trip', id], queryFn: () => api.get<Any>(`/api/v1/trips/${id}`), refetchInterval: 15_000 });
  if (q.isLoading) return <Loading />;
  if (q.error) return <Page title="Trip"><ErrorState error={q.error} retry={() => q.refetch()} /></Page>;
  const v = q.data!;
  const t = v.trip;
  const role: string = v.role;
  const dispatcher = role === 'CARRIER' && can('trip:dispatch');
  const ops = role === 'PLATFORM';
  const openEx = (v.exceptions as Any[]).filter((e) => e.status !== 'RESOLVED');
  const redHold = t.load.ewbRequired && t.ewb_status !== 'ACTIVE' && ['DISPATCH_CLEARED', 'EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING'].includes(t.state);
  const quarantined = (v.evidence as Any[]).filter((e) => e.ack_state === 'QUARANTINED_E1' && !e.resolution);

  return (
    <Page
      back={<Link to={`${base}/trips`} className="mb-3 inline-flex items-center gap-1 text-sm text-ink-3 hover:text-ink"><ArrowLeft size={15} /> All trips</Link>}
      title={<span className="flex flex-wrap items-center gap-2">{t.ref} <StatePill state={t.state} /> {t.execution_mode === 'B' && <Badge tone="warn">Mode B · proxy dispatch</Badge>}</span>}
      subtitle={<span>{t.load.origin.name} → {t.load.destination.name} · {km(t.distance_km)} · {t.load.vehicleLabel ?? t.load.vehicleClass} · shipment <Link className="text-brand hover:underline" to={`${base}/shipments/${t.shipment_id}`}>{v.shipment.ref}</Link></span>}
      actions={<TripActions v={v} dispatcher={dispatcher} ops={ops} role={role} />}
    >
      <div className="space-y-4">
        {redHold && <Callout tone="bad" title="Red Legal Hold — e-way bill Part-B not active" icon={<Lock size={18} />}>The truck cannot leave the gate until Part-B binds vehicle {t.load.registrationNo}. {dispatcher || ops ? 'Use “Update Part-B” above.' : 'The carrier dispatcher has been alerted.'}</Callout>}
        {t.state === 'COMPLIANCE_HOLD' && <Callout tone="bad" title="Compliance hold">{(v.clearance?.reasons ?? []).join(', ') || 'Registry verification failed'} — swap the vehicle/driver or renew the document.</Callout>}
        {quarantined.length > 0 && <Callout tone="warn" title={`${quarantined.length} evidence item(s) under verification (E1)`}>Photo or chain problem detected; the driver has been asked to re-capture. {ops ? 'Review in the Evidence tab.' : ''}</Callout>}
        {openEx.length > 0 && (
          <Card title={`Open exceptions (${openEx.length})`} padded={false}>
            <ul className="divide-y divide-line">
              {openEx.map((e) => <ExceptionRow key={e.id} e={e} canResolve={dispatcher || ops} tripId={t.id} />)}
            </ul>
          </Card>
        )}

        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'overview', label: 'Overview' }, { value: 'route', label: 'Route & dock' }, ...(v.shipment.tempMinC != null || v.shipment.tempMaxC != null ? [{ value: 'cold', label: 'Cold chain' }] : []), { value: 'timeline', label: 'Timeline', count: v.events.length }, { value: 'evidence', label: 'Evidence chain', count: v.evidence.length }, { value: 'compliance', label: 'Compliance' }, ...(role !== 'DRIVER' ? [{ value: 'money', label: 'Money & documents' }] : [])]} />

        {tab === 'overview' && <Overview v={v} />}
        {tab === 'route' && <div className="space-y-4"><HonestEta tripId={v.trip.id} />{role !== 'DRIVER' && <DockBooking tripId={v.trip.id} canBook={role === 'CARRIER' || role === 'SHIPPER' || ops} />}</div>}
        {tab === 'cold' && <ColdChainPanel tripId={v.trip.id} canLog={role === 'CARRIER' || ops} />}
        {tab === 'timeline' && <Timeline events={v.events} />}
        {tab === 'evidence' && <Evidence v={v} ops={ops} />}
        {tab === 'compliance' && <Compliance v={v} />}
        {tab === 'money' && <MoneyTab v={v} role={role} me={me} />}
      </div>
    </Page>
  );
}

function Overview({ v }: { v: Any }) {
  const t = v.trip;
  const positions = (v.positions as Any[]).map((p) => [p.lon, p.lat] as [number, number]);
  const last = positions.at(-1);
  const markers = [
    { id: 'o', lat: t.origin_lat, lon: t.origin_lon, kind: 'origin' as const, label: `Pickup: ${t.load.origin.name}` },
    { id: 'd', lat: t.dest_lat, lon: t.dest_lon, kind: 'dest' as const, label: `Drop: ${t.load.destination.name}` },
    ...(last ? [{ id: 'truck', lat: last[1], lon: last[0], kind: 'truck' as const, label: `${t.load.registrationNo} · ${ago(t.last_ping_at)}`, pulse: t.state === 'IN_TRANSIT', color: t.risk_level === 'HIGH' ? '#d03b3b' : '#0369a1' }] : []),
  ];
  const lines = [{ id: 'plan', coords: [[t.origin_lon, t.origin_lat], [t.dest_lon, t.dest_lat]] as Array<[number, number]>, color: '#94a3b8', dashed: true, width: 2 }, ...(positions.length > 1 ? [{ id: 'track', coords: positions, color: '#2a78d6', width: 4 }] : [])];
  const sla = t.sla ?? {};
  const late = t.eta_at && new Date(t.eta_at).getTime() > new Date(t.planned_delivery_at).getTime() + 3600_000;
  return (
    <div className="grid gap-4 xl:grid-cols-3">
      <div className="space-y-4 xl:col-span-2">
        <MapView markers={markers} lines={lines} height={380} />
        <Card>
          <div className="flex flex-wrap items-center gap-6">
            <div className="min-w-[200px] flex-1">
              <div className="mb-1 flex justify-between text-xs text-ink-3"><span>{t.load.origin.name}</span><span>{Number(t.progress_pct).toFixed(0)}%</span><span>{t.load.destination.name}</span></div>
              <Progress value={Number(t.progress_pct)} tone={late ? 'warn' : 'brand'} />
            </div>
            <KeyVal cols={3} items={[['ETA', <span className={late ? 'text-amber-700' : ''}>{dateTime(t.eta_at)}</span>], ['Committed by', dateTime(v.shipment.deliverBy)], ['Last ping', t.last_ping_at ? ago(t.last_ping_at) : '—']]} />
          </div>
        </Card>
        <PaperworkPanel shipmentId={t.shipment_id} tripId={t.id} compact />
      </div>
      <div className="space-y-4">
        <Card title="Load">
          <KeyVal items={[['Commodity', t.load.commodity ?? titleCase(t.load.cargoType)], ['Weight', kg(t.load.weightKg)], ['Packages', t.load.packages ?? '—'], ['Transit', duration(t.load.transitMin)], ['Pickup window', `${dateTime(v.shipment.pickupFrom)} – ${dateTime(v.shipment.pickupTo, { hour: '2-digit', minute: '2-digit' })}`], ['Temperature', t.load.tempRange ? `${t.load.tempRange[0]}° to ${t.load.tempRange[1]}°C` : 'Ambient']]} />
        </Card>
        <Card title="People & equipment">
          <KeyVal cols={1} items={[
            ['Vehicle', <span className="inline-flex items-center gap-1.5"><Truck size={15} /> {v.vehicle?.registration_no} · {v.vehicle?.make} {v.vehicle?.model}</span>],
            ['Driver', <span>{v.driver?.name} {v.driver?.phone_masked && <span className="text-ink-3">· {v.driver.phone_masked}</span>} {v.driver?.rating_avg && <Badge className="ml-1" icon={<Star size={11} />}>{Number(v.driver.rating_avg).toFixed(1)}</Badge>}</span>],
            ['Carrier', <span>{v.carrier?.name} <Badge tone={v.carrier?.trust_score >= 75 ? 'good' : 'warn'} className="ml-1">trust {v.carrier?.trust_score}</Badge></span>],
            ['Shipper', v.shipper?.name],
            ['Consignee', v.shipment.consignee?.name ?? '—'],
          ]} />
        </Card>
        <Card title="Service levels">
          <KeyVal items={[['Pickup', sla.pickupOnTime === undefined ? 'Pending' : sla.pickupOnTime ? 'On time' : `Late ${duration(sla.pickupDelayMin)}`], ['Delivery', sla.deliveryOnTime === undefined ? 'Pending' : sla.deliveryOnTime ? 'On time' : `Late ${duration(sla.deliveryDelayMin)}`], ['Penalty-free halts', duration(sla.exemptMin ?? 0)], ['Proof grade', <Grade grade={t.pod_grade} />], ['Carbon (WTW)', t.carbon?.wtwKg ? `${t.carbon.wtwKg} kg CO₂e` : '—'], ['Intensity', t.carbon?.intensityGPerTkm ? `${t.carbon.intensityGPerTkm} g/t·km` : '—']]} />
        </Card>
      </div>
    </div>
  );
}

function Timeline({ events }: { events: Any[] }) {
  if (!events.length) return <Empty title="No events yet" />;
  return (
    <Card padded={false}>
      <ol className="relative ml-6 border-l border-line py-4">
        {[...events].reverse().map((e) => (
          <li key={e.seq} className="mb-5 ml-5 pr-4">
            <span className={cx('absolute -left-[7px] mt-1.5 h-3.5 w-3.5 rounded-full border-2 border-white', e.kind === 'EXCEPTION' ? 'bg-critical' : e.kind === 'STATE_CHANGE' ? 'bg-sky-600' : e.kind === 'COMPLIANCE' ? 'bg-amber-500' : 'bg-slate-400')} />
            <div className="flex flex-wrap items-center gap-2 text-sm font-medium text-ink">{e.title} {e.to_state && <StatePill state={e.to_state} />}</div>
            <div className="mt-0.5 text-xs text-ink-3">{dateTime(e.at)} · {titleCase(e.actor_type)}{e.detail?.reason ? ` · ${e.detail.reason}` : ''}</div>
          </li>
        ))}
      </ol>
    </Card>
  );
}

function Evidence({ v, ops }: { v: Any; ops: boolean }) {
  const [resolve, setResolve] = useState<Any | null>(null);
  const [note, setNote] = useState('');
  const act = useAction((a: { id: string; resolution: string }) => api.post(`/api/v1/evidence/${a.id}/resolve`, { resolution: a.resolution, note }), { success: 'Quarantine resolved', invalidate: [['trip', v.trip.id]], onSuccess: () => setResolve(null) });
  const rows = v.evidence as Any[];
  if (!rows.length) return <Empty title="No evidence captured yet" body="Driver app entries, proxy milestones and consignee confirmations appear here, each SHA-256 chained to the previous one." />;
  return (
    <Card padded={false} title="Append-only evidence chain" subtitle="Every entry hashes its predecessor; device entries are Ed25519-signed. Quarantined (E1) entries stay as tombstones so the chain never breaks.">
      <div className="scroll-thin overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="border-b border-line text-left text-xs uppercase tracking-wide text-ink-3"><th className="px-3 py-2">#</th><th className="px-3 py-2">Event</th><th className="px-3 py-2">Source</th><th className="px-3 py-2">Grade</th><th className="px-3 py-2">Status</th><th className="px-3 py-2">Hash</th><th className="px-3 py-2">Received</th><th /></tr></thead>
          <tbody>
            {rows.map((e) => (
              <tr key={e.id} className="border-b border-line/60">
                <td className="px-3 py-2 text-xs text-ink-3 tabular">{e.device_session_seq}.{e.seq}</td>
                <td className="px-3 py-2"><div className="font-medium">{titleCase(e.event_type)}</div>{e.payload?.seal && <div className="text-xs text-ink-3">seal {e.payload.seal}</div>}{e.media_file_id && <a className="text-xs text-brand hover:underline" href={`/api/v1/files/${e.media_file_id}`} target="_blank" rel="noreferrer">view photo</a>}</td>
                <td className="px-3 py-2 text-xs">{titleCase(e.source)}</td>
                <td className="px-3 py-2"><Grade grade={e.grade} /></td>
                <td className="px-3 py-2"><StatePill state={e.ack_state} />{e.quarantine_reason && <div className="mt-1 max-w-[16rem] text-xs text-red-700">{e.quarantine_reason}</div>}{e.resolution && <div className="mt-1 text-xs text-ink-3">{titleCase(e.resolution)}</div>}</td>
                <td className="px-3 py-2 font-mono text-[11px] text-ink-3" title={`prev ${e.prev_hash}`}>{e.entry_hash.slice(0, 12)}…</td>
                <td className="px-3 py-2 text-xs text-ink-3">{dateTime(e.received_at)}</td>
                <td className="px-3 py-2 text-right">{ops && e.ack_state === 'QUARANTINED_E1' && !e.resolution && <Button size="sm" variant="secondary" onClick={() => setResolve(e)}>Review</Button>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Modal open={!!resolve} onClose={() => setResolve(null)} title="Resolve quarantined evidence" footer={<><Button variant="secondary" onClick={() => act.mutate({ id: resolve!.id, resolution: 'REJECTED' })} disabled={note.length < 3}>Reject</Button><Button onClick={() => act.mutate({ id: resolve!.id, resolution: 'ACCEPTED_AFTER_REVIEW' })} disabled={note.length < 3} loading={act.isPending}>Accept after review</Button></>}>
        <p className="mb-3 text-sm text-ink-3">Reason: {resolve?.quarantine_reason}</p>
        <Field label="Review note (kept in the audit trail)"><Textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      </Modal>
    </Card>
  );
}

function Compliance({ v }: { v: Any }) {
  const c = v.clearance;
  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card title="Pre-dispatch clearance" subtitle="VAHAN (vehicle) and SARATHI (driver) verified against the trip window">
        {c ? (
          <div className="space-y-3">
            <div className="flex items-center gap-2"><StatePill state={c.status} />{c.provisional_expires_at && <span className="text-xs text-amber-700">provisional until {dateTime(c.provisional_expires_at)}</span>}</div>
            {(c.reasons ?? []).length > 0 && <Callout tone="bad">{c.reasons.join(', ')}</Callout>}
            <ul className="divide-y divide-line text-sm">
              {(c.checks ?? []).map((ch: Any, i: number) => (
                <li key={i} className="flex items-center justify-between py-2"><span className="font-medium">{ch.check}</span><StatePill state={ch.outcome === 'OK' ? 'CLEARED_E3' : ch.outcome === 'UNAVAILABLE' ? 'PROVISIONAL_E2' : 'BLOCKED'} label={ch.outcome.toLowerCase()} /></li>
              ))}
            </ul>
            {c.provisional_note && <p className="text-xs text-ink-3">E2 note: {c.provisional_note}</p>}
          </div>
        ) : <Empty title="Not started" />}
      </Card>
      <Card title="E-way bill" subtitle="Required above ₹50,000 consignment value; Part-B binds the vehicle before gate-out">
        {v.trip.load.ewbRequired ? (
          <KeyVal items={[['Status', <StatePill state={v.ewb?.status ?? v.trip.ewb_status} />], ['EWB number', v.ewb?.ewb_number ?? '—'], ['Vehicle', v.ewb?.vehicle_no ?? 'not bound'], ['Valid until', dateTime(v.ewb?.valid_until)], ['Last error', v.ewb?.last_error_code ?? '—']]} />
        ) : <Callout tone="info">Not required — declared value is at or below ₹50,000.</Callout>}
      </Card>
    </div>
  );
}

function MoneyTab({ v, role }: { v: Any; role: string; me: unknown }) {
  const c = v.commercial;
  const doc = (d: string, invoiceId?: string) => `/api/v1/trips/${v.trip.id}/documents/${d}${invoiceId ? `?invoiceId=${invoiceId}` : ''}`;
  return (
    <div className="grid gap-4 lg:grid-cols-3">
      <Card title="Your commercial terms" subtitle="Each party sees only its own leg — upstream rates stay confidential">
        {c.access === 'OWN_LEG' ? (
          <KeyVal cols={1} items={[['Leg', titleCase(c.leg.leg)], ['Freight (excl. tax)', money(c.leg.amount_minor)], ['GST', `${money(c.leg.gst_minor)} · ${c.leg.gst_regime.replace(/_/g, ' ')}`], ...(c.leg.tds_section ? [['TDS', `${money(c.leg.tds_minor)} · ${c.leg.tds_section}`] as [string, string]] : []), ['Adjustments', (c.amendments ?? []).length ? c.amendments.map((a: Any) => `${titleCase(a.kind)} ${money(a.amount_minor)}`).join(', ') : 'None']]} />
        ) : c.access === 'PLATFORM' ? (
          <div className="space-y-3 text-sm">{(c.legs as Any[]).map((l) => <div key={l.id} className="flex justify-between"><span>{titleCase(l.leg)}</span><span className="font-medium tabular">{money(l.amount_minor)}</span></div>)}<div className="flex justify-between border-t border-line pt-2 font-semibold"><span>Platform margin</span><span className="tabular">{money((c.legs[0]?.leg === 'SHIPPER_PLATFORM' ? c.legs[0].amount_minor - c.legs[1]?.amount_minor : c.legs[1]?.amount_minor - c.legs[0]?.amount_minor) || 0)}</span></div></div>
        ) : <Callout tone="info" title="Redacted for your role">Commercial terms are not shown on this view.</Callout>}
      </Card>
      <Card title="Invoices & credit notes" padded={false}>
        {(v.invoices as Any[]).length ? (
          <ul className="divide-y divide-line">
            {(v.invoices as Any[]).map((i) => (
              <li key={i.id} className="flex items-center justify-between gap-2 px-4 py-2.5 text-sm">
                <div><div className="font-medium">{i.number}</div><div className="text-xs text-ink-3">{titleCase(i.kind)} · {i.gst_regime}{i.reverse_charge ? ' · RCM' : ''}</div></div>
                <div className="text-right"><div className="font-medium tabular">{money(i.total_minor)}</div><a className="text-xs text-brand hover:underline" href={doc('invoice', i.id)} target="_blank" rel="noreferrer">PDF</a></div>
              </li>
            ))}
          </ul>
        ) : <Empty title="Invoices are issued at delivery" />}
      </Card>
      <Card title="Documents">
        <div className="space-y-2">
          <a href={doc('lr')} target="_blank" rel="noreferrer" className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm hover:bg-slate-50"><FileText size={16} /> Consignment note (LR) — {role === 'SHIPPER' ? 'consignor copy' : role === 'CARRIER' ? 'transporter copy' : 'copy'}</a>
          <a href={doc('pod')} target="_blank" rel="noreferrer" className="flex items-center gap-2 rounded-lg border border-line px-3 py-2 text-sm hover:bg-slate-50"><PackageCheck size={16} /> Proof of delivery receipt</a>
        </div>
        {v.audit && (
          <div className="mt-4 rounded-lg bg-slate-50 p-3 text-sm">
            <div className="mb-1 font-medium">3-way audit: <StatePill state={v.audit.result === 'FAIL' ? 'BLOCKED' : 'CLEARED_E3'} label={v.audit.result} /></div>
            <div className="text-xs text-ink-3">Rate {v.audit.rate_ok ? '✓' : '✗'} · Proof {v.audit.proof_ok ? '✓' : '✗'} · Invoice {v.audit.invoice_ok ? '✓' : '✗'}</div>
          </div>
        )}
        {(v.advances as Any[]).length > 0 && <div className="mt-3 text-sm">Advances: {(v.advances as Any[]).map((a) => `${titleCase(a.kind)} ${money(a.amount_minor)} (${a.status.toLowerCase()})`).join(', ')}</div>}
      </Card>
    </div>
  );
}

function ExceptionRow({ e, canResolve, tripId }: { e: Any; canResolve: boolean; tripId: string }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const act = useAction(() => api.post(`/api/v1/exceptions/${e.id}/resolve`, { resolution: text }), { success: 'Exception resolved', invalidate: [['trip', tripId]], onSuccess: () => setOpen(false) });
  return (
    <li className="flex flex-wrap items-center gap-3 px-4 py-3">
      <AlertTriangle size={16} className={e.severity === 'CRITICAL' || e.severity === 'HIGH' ? 'text-critical' : 'text-amber-600'} />
      <div className="min-w-0 flex-1">
        <div className="text-sm font-medium">{e.title}</div>
        <div className="text-xs text-ink-3">{titleCase(e.kind)} · opened {ago(e.opened_at)}{e.penalty_exempt ? ' · penalty-exempt (driver safety)' : ''}</div>
      </div>
      <Severity level={e.severity} />
      {canResolve && <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>Resolve</Button>}
      <Modal open={open} onClose={() => setOpen(false)} title="Resolve exception" footer={<Button onClick={() => act.mutate(undefined)} disabled={text.length < 3} loading={act.isPending}>Resolve</Button>}>
        <Field label="What happened / what was done"><Textarea rows={3} value={text} onChange={(ev) => setText(ev.target.value)} placeholder="e.g. Driver confirmed police check at toll; resumed" /></Field>
      </Modal>
    </li>
  );
}

function TripActions({ v, dispatcher, ops, role }: { v: Any; dispatcher: boolean; ops: boolean; role: string }) {
  const t = v.trip;
  const id = t.id;
  const [modal, setModal] = useState<string | null>(null);
  const inv = [['trip', id]];
  const milestone = useAction((event: string) => api.post(`/api/v1/trips/${id}/milestones`, { event, note: 'Recorded by dispatcher (proxy)' }), { success: 'Milestone recorded (E2, server-sealed)', invalidate: inv });
  const partB = useAction(() => api.post<Any>(`/api/v1/trips/${id}/ewb/part-b`), { success: (r: Any) => (r.status === 'ACTIVE' ? 'E-way bill Part-B active — Red Legal Hold cleared' : `Part-B failed (${r.errorCode}) — hold stays on`), invalidate: inv });
  const recheck = useAction(() => api.post<Any>(`/api/v1/trips/${id}/compliance/recheck`), { success: (r: Any) => `Clearance: ${r.status}`, invalidate: inv });
  const share = useAction(() => api.post<{ trackUrl: string }>(`/api/v1/trips/${id}/share-links`), { onSuccess: (r) => { void navigator.clipboard?.writeText(r.trackUrl); setShareUrl(r.trackUrl); } });
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  const audit = useAction(() => api.post<Any>(`/api/v1/trips/${id}/audit`, { override: true, note: 'Ops reviewed E3 paper proof and timeline' }), { success: (r: Any) => `Audit ${r.result}`, invalidate: inv });
  const next: Record<string, string | undefined> = { DISPATCH_CLEARED: 'TRIP_STARTED', EN_ROUTE_PICKUP: 'ARRIVED_PICKUP', AT_PICKUP_LOADING: 'GATE_OUT', IN_TRANSIT: 'ARRIVED_DELIVERY', UNLOADING_DOCK: 'POD_PAPER_LR' };
  const nextLabel: Record<string, string> = { TRIP_STARTED: 'Mark started', ARRIVED_PICKUP: 'Arrived at pickup', GATE_OUT: 'Gate-out', ARRIVED_DELIVERY: 'Arrived at drop', POD_PAPER_LR: 'Paper LR signed (E3)' };
  const step = next[t.state];
  return (
    <>
      {role === 'SHIPPER' && <Button variant="secondary" icon={<Link2 size={15} />} onClick={() => share.mutate(undefined)} loading={share.isPending}>Share tracking link</Button>}
      {(dispatcher || ops) && step && <Button icon={<Route size={15} />} onClick={() => milestone.mutate(step)} loading={milestone.isPending}>{nextLabel[step]}</Button>}
      {(dispatcher || ops) && t.load.ewbRequired && t.ewb_status !== 'ACTIVE' && ['DISPATCH_CLEARED', 'EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING'].includes(t.state) && <Button variant="danger" icon={<Lock size={15} />} onClick={() => partB.mutate(undefined)} loading={partB.isPending}>Update Part-B</Button>}
      {(dispatcher || ops) && ['AWARDED_PENDING_COMPLIANCE', 'COMPLIANCE_HOLD'].includes(t.state) && <Button variant="secondary" icon={<ClipboardCheck size={15} />} onClick={() => recheck.mutate(undefined)} loading={recheck.isPending}>Re-run checks</Button>}
      {(dispatcher || ops) && ['AWARDED_PENDING_COMPLIANCE', 'COMPLIANCE_HOLD'].includes(t.state) && t.clearance_status !== 'BLOCKED' && <Button variant="secondary" icon={<ShieldAlert size={15} />} onClick={() => setModal('e2')}>Provisional E2</Button>}
      {dispatcher && ['DISPATCH_CLEARED', 'EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING', 'IN_TRANSIT'].includes(t.state) && <Button variant="secondary" icon={<Fuel size={15} />} onClick={() => setModal('advance')}>Advance</Button>}
      {dispatcher && ['AWARDED_PENDING_COMPLIANCE', 'COMPLIANCE_HOLD', 'DISPATCH_CLEARED', 'EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING', 'IN_TRANSIT', 'UNLOADING_DOCK'].includes(t.state) && <Button variant="secondary" icon={<UserRoundCog size={15} />} onClick={() => setModal('handoff')}>Handoff</Button>}
      {(dispatcher || ops) && t.state === 'IN_TRANSIT' && <Button variant="secondary" icon={<Wrench size={15} />} onClick={() => setModal('abort')}>Abort & rescue</Button>}
      {(role === 'SHIPPER' || role === 'CARRIER') && ['DELIVERED_CLEAN', 'DELIVERED_EXCEPTION', 'AUDITED_3WAY', 'SETTLED'].includes(t.state) && <Button variant="secondary" icon={<Gavel size={15} />} onClick={() => setModal('dispute')}>Raise dispute</Button>}
      {(role === 'SHIPPER' || role === 'CARRIER') && ['DELIVERED_CLEAN', 'DELIVERED_EXCEPTION', 'AUDITED_3WAY', 'SETTLED', 'DISPUTED_HOLD'].includes(t.state) && <Button variant="ghost" icon={<Star size={15} />} onClick={() => setModal('rate')}>Rate</Button>}
      {ops && ['DELIVERED_CLEAN', 'DELIVERED_EXCEPTION'].includes(t.state) && t.pod_grade === 'E3' && <Button variant="secondary" icon={<CheckCircle2 size={15} />} onClick={() => audit.mutate(undefined)} loading={audit.isPending}>E3 aging release</Button>}

      <Modal open={!!shareUrl} onClose={() => setShareUrl(null)} title="Consignee tracking link">
        <p className="mb-2 text-sm text-ink-3">Read-only, no login, no prices or personal data. Copied to your clipboard.</p>
        <div className="flex gap-2"><Input readOnly value={shareUrl ?? ''} /><Button variant="secondary" icon={<Copy size={15} />} onClick={() => void navigator.clipboard?.writeText(shareUrl ?? '')}>Copy</Button></div>
        <a href={shareUrl ?? '#'} target="_blank" rel="noreferrer" className="mt-3 inline-block text-sm text-brand hover:underline">Open the consignee view</a>
      </Modal>
      <SimpleForm open={modal === 'e2'} onClose={() => setModal(null)} title="Provisional E2 gate clearance" note="Use only when the government registry is down. Attach the physical documents' photo. The trip escalates to compliance hold if registry verification does not arrive within 24 hours." fields={[{ k: 'note', label: 'What did you verify physically?', textarea: true }]} submit={(f) => api.post(`/api/v1/trips/${id}/gate-clearance`, { note: f.note })} success="Provisional clearance recorded (24 h SLA)" invalidate={inv} />
      <SimpleForm open={modal === 'advance'} onClose={() => setModal(null)} title="Disburse trip advance" note="Paid from the working-capital pool (separate from escrow) and recovered automatically at settlement. Capped at 50% of the trip payout." fields={[{ k: 'kind', label: 'Type', options: ['FUEL', 'BATA', 'TOLL', 'OTHER'] }, { k: 'amount', label: 'Amount (₹)', type: 'number' }]} submit={(f) => api.post(`/api/v1/trips/${id}/advances`, { kind: f.kind, amountMinor: Math.round(Number(f.amount) * 100) })} success="Advance disbursed" invalidate={inv} />
      <HandoffModal open={modal === 'handoff'} onClose={() => setModal(null)} tripId={id} currentDriver={t.driver_id} />
      <SimpleForm open={modal === 'abort'} onClose={() => setModal(null)} title="Abort trip & open rescue order" note="Closes this trip at the current position (carrier is paid pro-rata) and opens an urgent replacement load for the remaining distance. The shipper is not charged twice." fields={[{ k: 'reason', label: 'Reason', textarea: true }]} submit={(f) => api.post(`/api/v1/trips/${id}/abort-rescue`, { reason: f.reason })} success="Trip aborted; rescue order opened" invalidate={inv} danger />
      <SimpleForm open={modal === 'dispute'} onClose={() => setModal(null)} title="Raise a dispute" note="Payout for this trip is held until operations resolve it (SLA 7 days). Evidence from the trip's chain is attached automatically." fields={[{ k: 'type', label: 'Type', options: ['SHORTAGE', 'DAMAGE', 'DELAY', 'DETENTION', 'RATE', 'BILLING', 'SERVICE_QUALITY', 'OTHER'] }, { k: 'claimed', label: 'Amount claimed (₹)', type: 'number' }, { k: 'description', label: 'Describe what happened', textarea: true }]} submit={(f) => api.post(`/api/v1/trips/${id}/disputes`, { type: f.type, claimedMinor: Math.round(Number(f.claimed || 0) * 100), description: f.description })} success="Dispute raised" invalidate={inv} />
      <RateModal open={modal === 'rate'} onClose={() => setModal(null)} tripId={id} role={role} />
    </>
  );
}

interface FieldSpec { k: string; label: string; type?: string; textarea?: boolean; options?: string[] }

export function SimpleForm({ open, onClose, title, note, fields, submit, success, invalidate, danger }: { open: boolean; onClose: () => void; title: string; note?: string; fields: FieldSpec[]; submit: (f: Record<string, string>) => Promise<unknown>; success: string; invalidate?: unknown[][]; danger?: boolean }) {
  const [f, setF] = useState<Record<string, string>>({});
  const act = useAction(() => submit(Object.fromEntries(fields.map((x) => [x.k, f[x.k] ?? x.options?.[0] ?? '']))), { success, invalidate: invalidate as never, onSuccess: () => { setF({}); onClose(); } });
  return (
    <Modal open={open} onClose={onClose} title={title} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button variant={danger ? 'danger' : 'primary'} onClick={() => act.mutate(undefined)} loading={act.isPending}>Confirm</Button></>}>
      {note && <p className="mb-4 text-sm text-ink-3">{note}</p>}
      <div className="space-y-3">
        {fields.map((x) => (
          <Field key={x.k} label={x.label}>
            {x.options ? <Select value={f[x.k] ?? x.options[0]} onChange={(e) => setF({ ...f, [x.k]: e.target.value })}>{x.options.map((o) => <option key={o} value={o}>{titleCase(o)}</option>)}</Select> : x.textarea ? <Textarea rows={3} value={f[x.k] ?? ''} onChange={(e) => setF({ ...f, [x.k]: e.target.value })} /> : <Input type={x.type ?? 'text'} value={f[x.k] ?? ''} onChange={(e) => setF({ ...f, [x.k]: e.target.value })} />}
          </Field>
        ))}
      </div>
    </Modal>
  );
}

function HandoffModal({ open, onClose, tripId, currentDriver }: { open: boolean; onClose: () => void; tripId: string; currentDriver: string }) {
  const drivers = useQuery({ queryKey: ['drivers'], queryFn: () => api.get<Any[]>('/api/v1/fleet/drivers?limit=200'), enabled: open });
  const [driver, setDriver] = useState('');
  const [reason, setReason] = useState('Driver phone battery dead');
  const act = useAction(() => api.post<Any>(`/api/v1/trips/${tripId}/handoff`, { newDriverId: driver, reason }), { success: (r: Any) => `Handed off — fencing token rotated to ${r.fencingToken}`, invalidate: [['trip', tripId]], onSuccess: onClose });
  const options = useMemo(() => (drivers.data ?? []).filter((d) => d.id !== currentDriver && d.status === 'ACTIVE'), [drivers.data, currentDriver]);
  return (
    <Modal open={open} onClose={onClose} title="Mid-trip driver handoff" footer={<Button onClick={() => act.mutate(undefined)} disabled={!driver} loading={act.isPending} icon={<Hand size={15} />}>Hand off</Button>}>
      <p className="mb-3 text-sm text-ink-3">The new driver's device starts a fresh evidence session; the old device can no longer drive this trip (fencing token rotation).</p>
      <div className="space-y-3">
        <Field label="New driver"><Select value={driver} onChange={(e) => setDriver(e.target.value)}><option value="">Choose…</option>{options.map((d) => <option key={d.id} value={d.id} disabled={d.availability === 'ON_TRIP'}>{d.name}{d.availability === 'ON_TRIP' ? ' (on a trip)' : ''}</option>)}</Select></Field>
        <Field label="Reason"><Input value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}

function RateModal({ open, onClose, tripId, role }: { open: boolean; onClose: () => void; tripId: string; role: string }) {
  const [stars, setStars] = useState(5);
  const [target, setTarget] = useState<'ORG' | 'DRIVER'>('ORG');
  const [comment, setComment] = useState('');
  const act = useAction(() => api.post(`/api/v1/trips/${tripId}/ratings`, { rateeType: target, stars, comment: comment || undefined }), { success: 'Thanks — rating recorded', invalidate: [['trip', tripId]], onSuccess: onClose });
  return (
    <Modal open={open} onClose={onClose} title="Rate this trip" footer={<Button onClick={() => act.mutate(undefined)} loading={act.isPending}>Submit</Button>}>
      {role === 'SHIPPER' && <Field label="Rate"><Select value={target} onChange={(e) => setTarget(e.target.value as 'ORG' | 'DRIVER')}><option value="ORG">Carrier</option><option value="DRIVER">Driver</option></Select></Field>}
      <div className="my-4 flex gap-1" role="radiogroup" aria-label="Stars">{[1, 2, 3, 4, 5].map((s) => <button key={s} onClick={() => setStars(s)} aria-label={`${s} stars`} className="p-1"><Star size={28} className={s <= stars ? 'fill-amber-400 text-amber-400' : 'text-slate-300'} /></button>)}</div>
      <Field label="Comment (optional)"><Textarea rows={2} value={comment} onChange={(e) => setComment(e.target.value)} /></Field>
    </Modal>
  );
}

export { MapPin };
