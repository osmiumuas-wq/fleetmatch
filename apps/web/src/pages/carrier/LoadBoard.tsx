import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { PLACES } from '@fleetmatch/shared';
import { Clock, Gavel, Octagon, Hourglass, IndianRupee, Lock, MapPin, Package, Repeat, ShieldCheck, Star, Truck } from 'lucide-react';
import { api } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { useAuth } from '../../lib/auth';
import { dateTime, duration, kg, km, money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Countdown, Empty, Field, Input, Loading, Modal, Page, Select, cx } from '../../components/ui';

type Any = Record<string, any>;

export default function LoadBoard() {
  const [filters, setFilters] = useState({ origin: '', dest: '', vehicleClass: '', sort: 'match' });
  const qs = new URLSearchParams(Object.entries(filters).filter(([, v]) => v)).toString();
  const q = useQuery({ queryKey: ['loadboard', qs], queryFn: () => api.get<{ items: Any[]; vehicleClasses: Array<{ code: string; label: string }> }>(`/api/v1/loadboard?${qs}`), refetchInterval: 15_000 });
  const [accepting, setAccepting] = useState<Any | null>(null);
  const [bidding, setBidding] = useState<Any | null>(null);
  return (
    <Page title="Load board" subtitle="Verified loads with your net receivable after GST and TDS — no hidden deductions. Prices improve as pickup approaches.">
      <Card className="mb-4">
        <div className="grid gap-3 sm:grid-cols-4">
          <Field label="From"><Select value={filters.origin} onChange={(e) => setFilters({ ...filters, origin: e.target.value })}><option value="">Any city</option>{PLACES.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</Select></Field>
          <Field label="To"><Select value={filters.dest} onChange={(e) => setFilters({ ...filters, dest: e.target.value })}><option value="">Any city</option>{PLACES.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</Select></Field>
          <Field label="Vehicle"><Select value={filters.vehicleClass} onChange={(e) => setFilters({ ...filters, vehicleClass: e.target.value })}><option value="">Any</option>{(q.data?.vehicleClasses ?? []).map((v) => <option key={v.code} value={v.code}>{v.label}</option>)}</Select></Field>
          <Field label="Sort by"><Select value={filters.sort} onChange={(e) => setFilters({ ...filters, sort: e.target.value })}><option value="match">Best match for my fleet</option><option value="pickup">Earliest pickup</option><option value="payout">Highest payout</option><option value="perkm">Best ₹/km</option></Select></Field>
        </div>
      </Card>
      {q.isLoading ? <Loading /> : !q.data?.items.length ? <Card><Empty icon={<Package />} title="No open loads match" body="New loads appear here instantly. Contract loads from your shippers show up first during their priority window." /></Card> : (
        <div className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
          {q.data.items.map((t) => <LoadCard key={t.id} t={t} onAccept={() => setAccepting(t)} onBid={() => setBidding(t)} />)}
        </div>
      )}
      {accepting && <AcceptModal t={accepting} onClose={() => setAccepting(null)} />}
      {bidding && <BidModal t={bidding} onClose={() => setBidding(null)} />}
    </Page>
  );
}

function LoadCard({ t, onAccept, onBid }: { t: Any; onAccept: () => void; onBid: () => void }) {
  const { can } = useAuth();
  const lock = useAction(() => api.post<Any>(`/api/v1/tenders/${t.id}/lock`), { success: (r: Any) => `Price locked at ${money(r.lockedPayoutMinor)} for ${Math.round(r.ttlSeconds / 60)} minutes`, invalidate: [['loadboard']] });
  const card = t.offer.card;
  const load = t.load;
  return (
    <div className={cx('flex flex-col rounded-xl border bg-white p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04)]', t.match.backhaul ? 'border-green-300' : 'border-line')}>
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            {t.phase === 'CONTRACT' && <Badge tone="good" icon={<ShieldCheck size={11} />}>Contract priority</Badge>}
            {t.mode === 'BID' && <Badge tone="warn" icon={<Gavel size={11} />}>Auction</Badge>}
            {t.match.backhaul && <Badge tone="good" icon={<Repeat size={11} />}>Backhaul for {t.match.backhaul.tripRef}</Badge>}
            {t.offer.escalations > 0 && <Badge tone="brand">Offer raised ×{t.offer.escalations}</Badge>}
          </div>
          <h3 className="mt-2 text-base font-semibold">{load.origin.name} → {load.destination.name}</h3>
          <div className="text-xs text-ink-3">{km(load.distanceKm)} · {duration(load.transitMin)} · {t.ref}</div>
        </div>
        <div className="text-right">
          <div className="text-xl font-semibold tabular">{money(t.offer.payoutMinor)}</div>
          <div className="text-xs text-ink-3">{money(t.offer.perKmMinor)}/km</div>
        </div>
      </div>
      <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm">
        <span className="flex items-center gap-1.5 text-ink-2"><Truck size={14} /> {t.vehicleLabel}</span>
        <span className="flex items-center gap-1.5 text-ink-2"><Package size={14} /> {kg(load.weightKg)} · {load.commodity ?? titleCase(load.cargoType)}</span>
        <span className="flex items-center gap-1.5 text-ink-2"><Clock size={14} /> {dateTime(t.pickupFrom)}</span>
        <span className="flex items-center gap-1.5 text-ink-2"><Star size={14} /> {t.shipper.name} · trust {t.shipper.trustScore}</span>
      </div>
      {card && (
        <div className="mt-3 rounded-lg bg-slate-50 p-3 text-sm">
          <div className="flex justify-between"><span className="text-ink-3">Freight</span><span className="tabular">{money(card.payoutMinor)}</span></div>
          <div className="flex justify-between"><span className="text-ink-3">GST ({card.gstMode.replace(/_/g, ' ')})</span><span className="tabular">{card.gstMinor ? `+ ${money(card.gstMinor)}` : 'RCM — paid by recipient'}</span></div>
          <div className="flex justify-between"><span className="text-ink-3">TDS {card.tdsRateBps ? `(${card.tdsRateBps / 100}%)` : ''}</span><span className="tabular">{card.tdsMinor ? `− ${money(card.tdsMinor)}` : 'nil'}</span></div>
          <div className="mt-1 flex justify-between border-t border-line pt-1 font-semibold"><span>You receive</span><span className="tabular">{money(card.netReceivableMinor)}</span></div>
          <div className="mt-1 text-[11px] text-ink-3">{card.settlementNote}{load.ewbRequired ? ' · e-way bill handled for you' : ''}</div>
        </div>
      )}
      {t.economics && <ProfitStrip e={t.economics} />}
      <EntryStrip entry={t.entry} />
      {(t.facility?.pickup?.median_dwell_min > 240 || t.facility?.drop?.median_dwell_min > 240) && (
        <div className="mt-2 flex items-start gap-1.5 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
          <Hourglass size={13} className="mt-0.5 shrink-0" />
          <span>Slow dock: {[t.facility.pickup && `loading ${duration(t.facility.pickup.median_dwell_min)}`, t.facility.drop && `unloading ${duration(t.facility.drop.median_dwell_min)}`].filter(Boolean).join(' · ')} median wait. Detention is billed automatically after 6 h.</span>
        </div>
      )}
      <div className="mt-3 flex items-center gap-2 text-xs text-ink-3">
        <MapPin size={13} />
        {t.match.backhaul ? `Your truck frees up ${t.match.backhaul.km} km away` : t.match.nearest ? `Nearest truck ${t.match.nearest.registrationNo}: ${km(t.match.nearest.deadheadKm)} to pickup` : t.match.compatibleVehicles ? 'Compatible trucks available' : 'No compatible truck free'}
        <span className="ml-auto font-medium text-ink-2">Match {t.match.score}</span>
      </div>
      {t.quoteLock && <Callout tone="good" icon={<Lock size={16} />}>Price locked at {money(t.quoteLock.lockedPayoutMinor)} · <Countdown to={t.quoteLock.expiresAt} /></Callout>}
      {t.phase === 'CONTRACT' && t.phaseEndsAt && <div className="mt-2 text-xs text-ink-3">Priority window closes in <Countdown to={t.phaseEndsAt} /></div>}
      <div className="mt-auto flex gap-2 pt-4">
        {t.mode === 'BID' ? (
          <Button className="flex-1" onClick={onBid} disabled={!can('tender:bid')} icon={<Gavel size={15} />}>{t.myBidMinor ? `Your bid ${money(t.myBidMinor)} · revise` : 'Place bid'}</Button>
        ) : (
          <>
            {!t.quoteLock && <Button variant="secondary" onClick={() => lock.mutate(undefined)} loading={lock.isPending} icon={<Lock size={15} />}>Lock price</Button>}
            <Button className="flex-1" onClick={onAccept} disabled={!can('tender:accept') || !t.match.compatibleVehicles}>Accept load</Button>
          </>
        )}
      </div>
    </div>
  );
}

const VERDICT: Record<string, { tone: 'good' | 'warn' | 'bad'; label: string }> = { GOOD: { tone: 'good', label: 'Profitable' }, THIN: { tone: 'warn', label: 'Thin margin' }, LOSS: { tone: 'bad', label: 'Loss-making' } };

// What this load leaves in the owner's pocket for a specific truck, after diesel, tolls, wear and fixed costs.
// City truck no-entry windows at pickup and drop: the wait is real time the truck is not earning.
function EntryStrip({ entry }: { entry?: Any }) {
  const rows = (['pickup', 'drop'] as const).map((k) => [k, entry?.[k]] as const).filter(([, e]) => e?.blocked);
  if (!rows.length) return null;
  return (
    <div className="mt-2 space-y-1 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">
      {rows.map(([k, e]) => (
        <div key={k} className="flex items-start gap-1.5"><Octagon size={13} className="mt-0.5 shrink-0" aria-hidden />
          <span><b>{k === 'pickup' ? 'Pickup' : 'Delivery'}: {e.city}</b> closed to trucks {e.window}; earliest entry {e.opensAt} (≈{duration(e.waitMin)} wait){e.exempt ? `. Exempt: ${e.exempt}` : ''}{e.status !== 'IN_FORCE' ? ' · indicative' : ''}</span>
        </div>
      ))}
    </div>
  );
}

function ProfitStrip({ e }: { e: Any }) {
  const [open, setOpen] = useState(false);
  const v = VERDICT[e.verdict] ?? VERDICT.THIN!;
  return (
    <div className="mt-2 rounded-lg border border-line px-3 py-2 text-xs">
      <button type="button" className="flex w-full items-center gap-2 text-left" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Badge tone={v.tone} icon={<IndianRupee size={11} />}>{v.label}</Badge>
        <span className="text-ink-2">{e.profitMinor >= 0 ? 'Profit' : 'Loss'} <b className="tabular">{money(Math.abs(e.profitMinor))}</b> on {e.regNo}{e.emptyKm ? ` incl. ${km(e.emptyKm)} empty` : ''}</span>
        <span className="ml-auto text-ink-3">break-even {money(e.breakEvenPerKmMinor)}/km</span>
      </button>
      {open && (
        <div className="mt-2 space-y-0.5 border-t border-line pt-2">
          {(e.lines as Any[]).map((l) => <div key={l.label} className="flex justify-between"><span className="text-ink-3">{l.label}</span><span className="tabular">{money(l.amountMinor)}</span></div>)}
          <div className="flex justify-between font-medium"><span>Margin</span><span>{e.marginPct}%</span></div>
          {!e.customCosts && <div className="text-[11px] text-ink-3">Standard costs for this truck size — enter your own in Truck economics.</div>}
        </div>
      )}
    </div>
  );
}

function useFleet() {
  const vehicles = useQuery({ queryKey: ['vehicles'], queryFn: () => api.get<Any[]>('/api/v1/fleet/vehicles?limit=200') });
  const drivers = useQuery({ queryKey: ['drivers'], queryFn: () => api.get<Any[]>('/api/v1/fleet/drivers?limit=200') });
  return { vehicles, drivers };
}

function AcceptModal({ t, onClose }: { t: Any; onClose: () => void }) {
  const nav = useNavigate();
  const { vehicles, drivers } = useFleet();
  const compatible = useMemo(() => (vehicles.data ?? []).filter((v) => v.capacity_kg >= t.load.weightKg && v.body_type === t.load.bodyType && v.status === 'ACTIVE'), [vehicles.data, t]);
  const [vehicleId, setVehicleId] = useState(t.match.backhaul?.vehicleId ?? t.match.nearest?.vehicleId ?? '');
  const [driverId, setDriverId] = useState('');
  const [mode, setMode] = useState<'A' | 'B'>('A');
  const accept = useAction(() => api.post<Any>(`/api/v1/tenders/${t.id}/accept`, { vehicleId: vehicleId || compatible[0]?.id, driverId, executionMode: mode, quoteLockId: t.quoteLock?.id }), { success: (r: Any) => `Load won — trip ${r.tripRef} created. Compliance checks are running.`, invalidate: [['loadboard'], ['vehicles'], ['drivers']], onSuccess: (r: Any) => nav(`/app/carrier/trips/${r.tripId}`) });
  const freeDrivers = (drivers.data ?? []).filter((d) => d.status === 'ACTIVE');
  return (
    <Modal open onClose={onClose} title={`Accept ${t.load.origin.name} → ${t.load.destination.name}`} footer={<><Button variant="secondary" onClick={onClose}>Cancel</Button><Button onClick={() => accept.mutate(undefined)} disabled={!driverId || !(vehicleId || compatible[0])} loading={accept.isPending}>Confirm & lock capacity</Button></>}>
      <div className="space-y-4">
        <Field label="Truck" hint="Only trucks with the right capacity, body type and valid documents are listed">
          <Select value={vehicleId || compatible[0]?.id || ''} onChange={(e) => setVehicleId(e.target.value)}>
            {compatible.map((v) => <option key={v.id} value={v.id} disabled={v.compliance?.status === 'BLOCKED'}>{v.registration_no} · {titleCase(v.vehicle_class)}{v.availability === 'ON_TRIP' ? ' · on a trip' : ''}{v.compliance?.status === 'BLOCKED' ? ' · documents expired' : v.compliance?.status === 'EXPIRING' ? ' · docs expiring' : ''}</option>)}
          </Select>
        </Field>
        <Field label="Driver" hint="Drivers who exceeded safe driving hours are blocked automatically">
          <Select value={driverId} onChange={(e) => setDriverId(e.target.value)}>
            <option value="">Choose a driver…</option>
            {freeDrivers.map((d) => <option key={d.id} value={d.id} disabled={d.compliance?.status === 'BLOCKED'}>{d.name}{d.availability === 'ON_TRIP' ? ' · on a trip' : ''}{d.has_app ? '' : ' · no app'}</option>)}
          </Select>
        </Field>
        <Field label="How will the trip be tracked?">
          <div className="grid grid-cols-2 gap-2">
            {(['A', 'B'] as const).map((m) => (
              <button key={m} type="button" onClick={() => setMode(m)} className={cx('rounded-lg border p-3 text-left text-sm', mode === m ? 'border-ink ring-2 ring-ink/10' : 'border-line')}>
                <div className="font-medium">{m === 'A' ? 'Driver app' : 'Dispatcher proxy'}</div>
                <div className="text-xs text-ink-3">{m === 'A' ? 'Signed offline evidence from the phone' : 'You update milestones; shipper is told'}</div>
              </button>
            ))}
          </div>
        </Field>
        <Callout tone="info">Accepting reserves the truck and driver exclusively for this trip window. If anyone else accepted a moment earlier you'll be told immediately — nothing is double-booked.</Callout>
      </div>
    </Modal>
  );
}

function BidModal({ t, onClose }: { t: Any; onClose: () => void }) {
  const { vehicles, drivers } = useFleet();
  const compatible = (vehicles.data ?? []).filter((v) => v.capacity_kg >= t.load.weightKg && v.body_type === t.load.bodyType && v.status === 'ACTIVE');
  const [amount, setAmount] = useState(Math.round(t.offer.payoutMinor / 100));
  const [vehicleId, setVehicleId] = useState('');
  const [driverId, setDriverId] = useState('');
  const bid = useAction(() => api.post(`/api/v1/tenders/${t.id}/bids`, { amountMinor: Math.round(amount * 100), vehicleId: vehicleId || compatible[0]?.id, driverId }), { success: 'Bid placed — you will be notified when bidding closes', invalidate: [['loadboard']], onSuccess: onClose });
  return (
    <Modal open onClose={onClose} title="Place a bid" footer={<Button onClick={() => bid.mutate(undefined)} disabled={!driverId} loading={bid.isPending}>Submit bid</Button>}>
      <p className="mb-4 text-sm text-ink-3">The lowest bid adjusted for carrier trust wins when bidding closes{t.phaseEndsAt ? <> in <Countdown to={t.phaseEndsAt} /></> : ''}. Bids above the load's maximum payout are rejected.</p>
      <div className="space-y-3">
        <Field label="Your payout (₹, excl. GST)"><Input type="number" value={amount} onChange={(e) => setAmount(Number(e.target.value))} /></Field>
        <Field label="Truck"><Select value={vehicleId || compatible[0]?.id || ''} onChange={(e) => setVehicleId(e.target.value)}>{compatible.map((v) => <option key={v.id} value={v.id}>{v.registration_no}</option>)}</Select></Field>
        <Field label="Driver"><Select value={driverId} onChange={(e) => setDriverId(e.target.value)}><option value="">Choose…</option>{(drivers.data ?? []).filter((d) => d.status === 'ACTIVE').map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}</Select></Field>
      </div>
    </Modal>
  );
}
