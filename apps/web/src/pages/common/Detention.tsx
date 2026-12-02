import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Clock, Factory, Hourglass, IndianRupee } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction } from '../../lib/hooks';
import { dateTime, duration, money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Empty, Field, Grid, Loading, Modal, Page, Stat, Table, Tabs, Textarea } from '../../components/ui';
import { HBars } from '../../components/charts';

type Any = Record<string, any>;

const TONE: Record<string, 'good' | 'warn' | 'bad' | 'neutral'> = { PROPOSED: 'warn', ACCEPTED: 'good', DISPUTED: 'bad', WAIVED: 'neutral', NO_CHARGE: 'neutral' };

export default function Detention() {
  const { me } = useAuth();
  const [tab, setTab] = useState('claims');
  const [status, setStatus] = useState('');
  const [act, setAct] = useState<{ claim: Any; action: 'ACCEPT' | 'DISPUTE' | 'WAIVE' } | null>(null);
  const q = useQuery({ queryKey: ['detention', status], queryFn: () => api.get<Any>(`/api/v1/detention${status ? `?status=${status}` : ''}`) });
  const scores = useQuery({ queryKey: ['facility-scores'], queryFn: () => api.get<Any[]>('/api/v1/facilities/scores') });
  if (q.isLoading) return <Loading />;
  const d = q.data!;
  const st = d.stats;
  const orgId = me?.org.id;
  const isShipperSide = me?.org.type === 'SHIPPER';
  const claims = d.claims as Any[];
  const mine = (scores.data ?? []).filter((s) => s.shipper_org_id === orgId);
  return (
    <Page title="Loading & unloading wait" subtitle={isShipperSide ? 'How long trucks wait at your docks, and the detention that follows. The first 6 hours at each stop are free; after that a daily rate by truck size applies.' : 'FleetMatch times every pickup and drop from GPS and dock events. Waits beyond the free 6 hours become a detention claim on the shipper — no phone calls, no arguments.'}>
      {st.open > 0 && <div className="mb-3"><Callout tone="warn" icon={<Hourglass size={18} />} title={`${st.open} detention claim(s) awaiting the shipper`}>{money(st.open_minor)} pending. {isShipperSide ? 'Accept to add it to the invoice, or dispute with a note if the delay was the carrier’s.' : 'The shipper is asked to accept or dispute; accepted claims are added to your payout automatically.'}</Callout></div>}
      <Grid cols={4}>
        <Stat label="Stops timed" value={st.stops} icon={<Clock size={16} />} />
        <Stat label="Average wait" value={duration(st.avg_dwell_min)} hint="arrival to release" icon={<Hourglass size={16} />} tone={st.avg_dwell_min > 360 ? 'warn' : 'neutral'} />
        <Stat label="Pending detention" value={money(st.open_minor, { compact: true })} icon={<IndianRupee size={16} />} tone={st.open ? 'warn' : 'neutral'} />
        <Stat label="Detention accepted" value={money(st.accepted_minor, { compact: true })} icon={<IndianRupee size={16} />} tone="good" />
      </Grid>
      <div className="mt-4">
        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'claims', label: 'Claims', count: claims.length }, { value: 'facilities', label: 'Facility wait times', count: scores.data?.length }]} />
        {tab === 'claims' && (
          <Card padded={false} action={<div className="flex flex-wrap gap-1">{['', 'PROPOSED', 'ACCEPTED', 'DISPUTED', 'NO_CHARGE'].map((s) => <Button key={s} size="sm" variant={status === s ? 'primary' : 'ghost'} onClick={() => setStatus(s)}>{s ? titleCase(s) : 'All'}</Button>)}</div>}>
            <Table rows={claims} empty={<Empty icon={<Hourglass />} title="No detention claims" body="Claims appear automatically when a stop runs past the free time." />} columns={[
              { key: 't', header: 'Trip · stop', render: (c: Any) => <div><div className="font-medium">{c.trip_ref} · {c.stop === 'PICKUP' ? 'Loading' : 'Unloading'}</div><div className="text-xs text-ink-3">{c.facility ?? c.place_code}</div></div> },
              { key: 'p', header: isShipperSide ? 'Carrier' : 'Shipper', render: (c: Any) => (isShipperSide ? c.carrier : c.shipper) },
              { key: 'w', header: 'Wait', render: (c: Any) => <div className="text-xs"><div className="font-medium">{duration(c.dwell_min)}</div><div className="text-ink-3">{dateTime(c.arrived_at)} → {dateTime(c.released_at)}</div></div> },
              { key: 'b', header: 'Billable', align: 'right', render: (c: Any) => (c.billable_min ? duration(c.billable_min) : '—') },
              { key: 'a', header: 'Amount', align: 'right', render: (c: Any) => (c.status === 'NO_CHARGE' && c.billable_min > 0 && !Number(c.amount_minor) ? <span className="text-xs text-ink-3">not billed</span> : <span className="font-medium">{money(c.amount_minor)}</span>) },
              { key: 's', header: 'Status', render: (c: Any) => <div><Badge tone={TONE[c.status] ?? 'neutral'}>{titleCase(c.status)}</Badge>{c.note && <div className="mt-0.5 max-w-56 text-[11px] text-ink-3">{c.note}</div>}</div> },
              { key: 'x', header: '', align: 'right', render: (c: Any) => c.status === 'PROPOSED' && (
                <div className="flex justify-end gap-1">
                  {(c.shipper_org_id === orgId || me?.isPlatform) && <><Button size="sm" onClick={() => setAct({ claim: c, action: 'ACCEPT' })}>Accept</Button><Button size="sm" variant="secondary" onClick={() => setAct({ claim: c, action: 'DISPUTE' })}>Dispute</Button></>}
                  {c.carrier_org_id === orgId && <Button size="sm" variant="ghost" onClick={() => setAct({ claim: c, action: 'WAIVE' })}>Waive</Button>}
                </div>
              ) },
            ]} />
          </Card>
        )}
        {tab === 'facilities' && (
          <div className="grid gap-4 xl:grid-cols-3">
            <Card className="xl:col-span-2" padded={false} subtitle="Median wait per dock across the FleetMatch network, last 180 days (at least 2 visits). Carriers see this on every load before they bid.">
              {scores.isLoading ? <Loading /> : (
                <Table rows={scores.data ?? []} empty={<Empty icon={<Factory />} title="Not enough visits yet" />} columns={[
                  { key: 'f', header: 'Facility', render: (s: Any) => <div><div className="font-medium">{s.facility ?? s.place_code}</div><div className="text-xs text-ink-3">{s.shipper} · {s.stop === 'PICKUP' ? 'loading' : 'unloading'}</div></div> },
                  { key: 'v', header: 'Visits', align: 'right', render: (s: Any) => s.visits },
                  { key: 'm', header: 'Median wait', align: 'right', render: (s: Any) => <span className={s.median_dwell_min > 360 ? 'font-medium text-critical' : s.median_dwell_min > 240 ? 'text-amber-700' : ''}>{duration(s.median_dwell_min)}</span> },
                  { key: 'o', header: 'Over free time', align: 'right', render: (s: Any) => `${s.over_free_pct}%` },
                  { key: 'p', header: 'Detention paid', align: 'right', render: (s: Any) => money(s.detention_paid) },
                ]} />
              )}
            </Card>
            <Card title={isShipperSide ? 'Your docks' : 'Slowest docks'} subtitle="Median hours from arrival to release">
              <HBars format={(v) => `${(v / 60).toFixed(1)} h`} max={Math.max(720, ...((isShipperSide ? mine : scores.data ?? []) as Any[]).map((s) => s.median_dwell_min))} data={((isShipperSide ? mine : scores.data ?? []) as Any[]).slice(0, 8).map((s) => ({ label: s.facility ?? s.place_code, value: s.median_dwell_min, hint: `${s.visits} visits` }))} />
              {isShipperSide && !mine.length && <p className="text-sm text-ink-3">Not enough visits at your docks yet.</p>}
            </Card>
          </div>
        )}
      </div>
      <DecideModal act={act} onClose={() => setAct(null)} />
    </Page>
  );
}

function DecideModal({ act, onClose }: { act: { claim: Any; action: 'ACCEPT' | 'DISPUTE' | 'WAIVE' } | null; onClose: () => void }) {
  const [note, setNote] = useState('');
  const go = useAction(() => api.post(`/api/v1/detention/${act!.claim.id}`, { action: act!.action, note: note || undefined }), { success: act?.action === 'ACCEPT' ? 'Detention accepted — added to the invoice and payout' : act?.action === 'DISPUTE' ? 'Disputed — the carrier has been told' : 'Claim waived', invalidate: [['detention'], ['facility-scores']], onSuccess: () => { setNote(''); onClose(); } });
  const c = act?.claim;
  const verb = act?.action === 'ACCEPT' ? 'Accept' : act?.action === 'DISPUTE' ? 'Dispute' : 'Waive';
  return (
    <Modal open={!!act} onClose={onClose} title={`${verb} detention · ${c?.trip_ref ?? ''}`} footer={<Button variant={act?.action === 'ACCEPT' ? 'primary' : 'secondary'} disabled={act?.action === 'DISPUTE' && note.trim().length < 5} loading={go.isPending} onClick={() => go.mutate(undefined)}>{verb} {c ? money(c.amount_minor) : ''}</Button>}>
      {c && <p className="mb-3 text-sm">Truck waited <b>{duration(c.dwell_min)}</b> at {c.facility ?? c.place_code} ({c.stop === 'PICKUP' ? 'loading' : 'unloading'}); {duration(c.free_min)} is free, {duration(c.billable_min)} billable at {money(c.day_rate_minor)} a day.</p>}
      {act?.action === 'ACCEPT' && <p className="mb-3 text-xs text-ink-3">The amount is added to the freight on both sides as an approved amendment: unpaid invoices are reissued, and if the trip has already settled, debit notes are raised to the shipper and on the carrier bill.</p>}
      <Field label={act?.action === 'DISPUTE' ? 'Why is this not owed? (required)' : 'Note (optional)'}><Textarea rows={3} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
    </Modal>
  );
}
