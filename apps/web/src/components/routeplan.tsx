// Honest ETA (legal breaks, overnight rest, city no-entry waits) and dock slot booking for a trip.

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { BedDouble, CalendarClock, Coffee, Octagon, Truck } from 'lucide-react';
import { api } from '../lib/api';
import { useAction } from '../lib/hooks';
import { dateTime, duration, km } from '../lib/format';
import { Badge, Button, Callout, Card, Empty, Loading, cx } from './ui';

type Any = Record<string, any>;
const hm = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
const ICON = { DRIVE: Truck, BREAK: Coffee, REST: BedDouble, WAIT_NO_ENTRY: Octagon } as const;
const LABEL = { DRIVE: 'Drive', BREAK: 'Break', REST: 'Rest', WAIT_NO_ENTRY: 'Wait — no entry' } as const;

export function HonestEta({ tripId }: { tripId: string }) {
  const [drivers, setDrivers] = useState<1 | 2>(1);
  const q = useQuery({ queryKey: ['trip-plan', tripId, drivers], queryFn: () => api.get<Any>(`/api/v1/trips/${tripId}/plan?drivers=${drivers}`), refetchInterval: 5 * 60_000 });
  const p = q.data;
  return (
    <Card title="Honest ETA" subtitle="Legal driving limits (30-minute break after 5 h, 8 h a day for one driver) and city truck no-entry windows, not just distance ÷ speed." action={<div className="flex gap-1">{([1, 2] as const).map((n) => <Button key={n} size="sm" variant={drivers === n ? 'primary' : 'ghost'} onClick={() => setDrivers(n)}>{n === 1 ? 'One driver' : 'Two drivers'}</Button>)}</div>}>
      {q.isLoading || !p ? <Loading /> : (
        <div className="space-y-3">
          {p.pickupEntry?.blocked && <Callout tone="warn" title={`Pickup: ${p.pickupEntry.city} is closed to trucks ${p.pickupEntry.window}`}>Earliest entry {p.pickupEntry.opensAt} — about {duration(p.pickupEntry.waitMin)} after the planned pickup.{p.pickupEntry.status !== 'IN_FORCE' ? ' Timing is indicative.' : ''}</Callout>}
          {p.entry?.blocked && <Callout tone="warn" title={`Delivery: ${p.entry.city} is closed to trucks ${p.entry.window}`}>The truck would reach the city during the no-entry window; plan to enter at {p.entry.opensAt}.{p.entry.exempt ? ` Exempt: ${p.entry.exempt}.` : ''}{p.entry.status !== 'IN_FORCE' ? ' Timing is indicative.' : ''}</Callout>}
          <div className="grid gap-3 sm:grid-cols-4">
            <Fact label="Realistic arrival" value={dateTime(p.arriveAt)} tone={p.lateByMin ? 'bad' : undefined} />
            <Fact label="Distance ÷ speed says" value={dateTime(p.naiveArriveAt)} />
            <Fact label="Promised" value={p.promisedAt ? dateTime(p.promisedAt) : '—'} />
            <Fact label={p.lateByMin ? 'Late by' : 'Buffer'} value={p.lateByMin ? duration(p.lateByMin) : p.promisedAt ? duration(Math.max(0, Math.round((new Date(p.promisedAt).getTime() - new Date(p.arriveAt).getTime()) / 60000))) : '—'} tone={p.lateByMin ? 'bad' : 'good'} />
          </div>
          <p className="text-xs text-ink-3">{p.fromNow ? `From the truck's last position, ${km(p.remainingKm)} to go.` : `${km(p.remainingKm)} from pickup.`} {duration(p.driveMin)} driving + {duration(p.breakMin)} breaks + {duration(p.restMin)} rest{p.waitMin ? ` + ${duration(p.waitMin)} waiting to enter` : ''}.</p>
          <ol className="space-y-1">
            {(p.segments as Any[]).map((s, i) => {
              const I = ICON[s.kind as keyof typeof ICON];
              return (
                <li key={i} className={cx('flex items-center gap-2 rounded-lg px-2 py-1 text-xs', s.kind === 'DRIVE' ? 'bg-slate-50' : s.kind === 'WAIT_NO_ENTRY' ? 'bg-amber-50 text-amber-900' : s.kind === 'REST' ? 'bg-indigo-50 text-indigo-900' : 'bg-green-50 text-green-900')}>
                  <I size={13} aria-hidden />
                  <span className="w-28 shrink-0 tabular">{hm(s.startAt)}–{hm(s.endAt)}</span>
                  <span className="font-medium">{LABEL[s.kind as keyof typeof LABEL]}</span>
                  <span className="text-ink-3">{duration(s.minutes)}{s.km ? ` · ${km(s.km)}` : ''}</span>
                  {s.note && <span className="ml-auto truncate text-ink-3">{s.note}</span>}
                </li>
              );
            })}
          </ol>
        </div>
      )}
    </Card>
  );
}

function Fact({ label, value, tone }: { label: string; value: string; tone?: 'bad' | 'good' }) {
  return <div className="rounded-lg border border-line p-2"><div className="text-[11px] text-ink-3">{label}</div><div className={cx('text-sm font-semibold', tone === 'bad' && 'text-critical', tone === 'good' && 'text-green-800')}>{value}</div></div>;
}

export function DockBooking({ tripId, canBook }: { tripId: string; canBook: boolean }) {
  return (
    <Card title="Dock appointments" subtitle="Book a loading or unloading slot at the shipper's dock. The detention clock starts at the slot; arriving more than an hour after it forfeits detention.">
      <div className="grid gap-4 lg:grid-cols-2">
        <StopSlots tripId={tripId} stop="PICKUP" canBook={canBook} />
        <StopSlots tripId={tripId} stop="DROP" canBook={canBook} />
      </div>
    </Card>
  );
}

function StopSlots({ tripId, stop, canBook }: { tripId: string; stop: 'PICKUP' | 'DROP'; canBook: boolean }) {
  const q = useQuery({ queryKey: ['dock-slots', tripId, stop], queryFn: () => api.get<Any>(`/api/v1/trips/${tripId}/dock-slots?stop=${stop}`) });
  const [day, setDay] = useState(0);
  const book = useAction((slotStart: string) => api.post(`/api/v1/trips/${tripId}/dock-slots`, { stop, slotStart }), { success: 'Dock slot booked — the other party has been told', invalidate: [['dock-slots', tripId, stop]] });
  const cancel = useAction((id: string) => api.del(`/api/v1/dock-appointments/${id}`), { success: 'Appointment cancelled', invalidate: [['dock-slots', tripId, stop]] });
  const d = q.data;
  const label = stop === 'PICKUP' ? 'Loading' : 'Unloading';
  if (q.isLoading) return <Loading />;
  if (!d?.dock) return <div><div className="mb-1 text-sm font-semibold">{label}</div><Empty icon={<CalendarClock />} title="No dock calendar" body="The shipper has not published slots for this stop; the truck is served first come, first served." /></div>;
  const a = d.appointment;
  const slots = (d.days[day]?.slots ?? []) as Any[];
  return (
    <div>
      <div className="mb-1 flex items-center justify-between"><span className="text-sm font-semibold">{label} · {d.dock.name}</span><span className="text-xs text-ink-3">{d.dock.openFrom}–{d.dock.openTo}</span></div>
      {a ? (
        <div className="mb-2 flex items-center justify-between rounded-lg bg-sky-50 px-3 py-2 text-sm">
          <span><Badge tone={a.status === 'MISSED' ? 'bad' : a.status === 'COMPLETED' ? 'good' : 'brand'}>{a.status.toLowerCase()}</Badge> {dateTime(a.slot_start)} – {hm(a.slot_end)}</span>
          {canBook && a.status === 'BOOKED' && <Button size="sm" variant="ghost" loading={cancel.isPending} onClick={() => cancel.mutate(a.id)}>Cancel</Button>}
        </div>
      ) : <p className="mb-2 text-xs text-ink-3">No slot booked yet.</p>}
      {canBook && (!a || a.status === 'BOOKED') && (
        <>
          <div className="mb-2 flex gap-1">{(d.days as Any[]).map((x, i) => <Button key={x.day} size="sm" variant={day === i ? 'primary' : 'ghost'} onClick={() => setDay(i)}>{new Date(`${x.day}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })}</Button>)}</div>
          <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-4">
            {slots.map((s) => {
              const mine = a && new Date(a.slot_start).getTime() === new Date(s.start).getTime();
              return <button key={s.start} type="button" disabled={s.free === 0 || !!mine || book.isPending} onClick={() => book.mutate(s.start)} className={cx('rounded-lg border px-2 py-1.5 text-xs', mine ? 'border-brand bg-sky-100 font-semibold' : s.free === 0 ? 'cursor-not-allowed border-line bg-slate-100 text-ink-3 line-through' : 'border-line hover:border-brand')}>{hm(s.start)}<span className="block text-[10px] text-ink-3">{mine ? 'yours' : `${s.free}/${s.bays} free`}</span></button>;
            })}
            {!slots.length && <span className="col-span-full text-xs text-ink-3">No open slots this day.</span>}
          </div>
        </>
      )}
    </div>
  );
}
