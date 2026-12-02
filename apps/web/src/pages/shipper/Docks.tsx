import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CalendarClock, CheckCircle2, Plus, Warehouse, XCircle } from 'lucide-react';
import { PLACES } from '@fleetmatch/shared';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction } from '../../lib/hooks';
import { titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Empty, Field, Grid, Input, Loading, Modal, Page, Select, Stat, cx } from '../../components/ui';

type Any = Record<string, any>;
const istToday = () => new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
const hm = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });

export default function Docks() {
  const { can } = useAuth();
  const [day, setDay] = useState(istToday());
  const [add, setAdd] = useState(false);
  const q = useQuery({ queryKey: ['docks', day], queryFn: () => api.get<Any>(`/api/v1/docks?day=${day}`), refetchInterval: 60_000 });
  if (q.isLoading) return <Loading />;
  const d = q.data!;
  const booked = (d.docks as Any[]).reduce((s, x) => s + x.schedule.reduce((a: number, sl: Any) => a + sl.appointments.length, 0), 0);
  const capacity = (d.docks as Any[]).reduce((s, x) => s + x.schedule.reduce((a: number, sl: Any) => a + sl.bays, 0), 0);
  return (
    <Page title="Dock calendar" subtitle="Publish loading and unloading slots; carriers book a slot for each truck. Trucks that keep their slot are served on time, the detention clock starts at the slot, and a truck that misses its slot by more than an hour cannot claim detention." actions={<div className="flex gap-2"><Input type="date" value={day} onChange={(e) => setDay(e.target.value)} className="w-40" />{can('shipment:create') && <Button icon={<Plus size={15} />} onClick={() => setAdd(true)}>Add dock</Button>}</div>}>
      <Grid cols={4}>
        <Stat label="Docks" value={d.docks.length} icon={<Warehouse size={16} />} />
        <Stat label="Slots booked this day" value={`${booked} / ${capacity}`} hint="bookings / bay-slots" icon={<CalendarClock size={16} />} />
        <Stat label="Slots kept" value={d.stats.kept} icon={<CheckCircle2 size={16} />} tone="good" />
        <Stat label="Slots missed" value={d.stats.missed} hint="truck over an hour late" icon={<XCircle size={16} />} tone={d.stats.missed ? 'warn' : 'neutral'} />
      </Grid>
      {!d.docks.length && <div className="mt-4"><Callout tone="info" title="No docks yet">Add a dock for each warehouse or plant gate. Carriers then see free slots on the trip page and book them.</Callout></div>}
      <div className="mt-4 space-y-4">
        {(d.docks as Any[]).map((k) => (
          <Card key={k.id} title={<span className="flex items-center gap-2">{k.name} {!k.active && <Badge>paused</Badge>}</span>} subtitle={`${PLACES.find((p) => p.code === k.place_code)?.name ?? k.place_code} · ${k.open_from}–${k.open_to} · ${k.slot_min}-minute slots · ${k.bays} bays · ${titleCase(k.handles)}`} action={<DockToggle dock={k} />}>
            {!k.schedule.length ? <Empty title="Closed this day" /> : (
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">
                {(k.schedule as Any[]).map((s) => (
                  <div key={s.start} className={cx('rounded-lg border p-2 text-xs', s.free === 0 ? 'border-amber-300 bg-amber-50' : s.appointments.length ? 'border-sky-200 bg-sky-50' : 'border-line')}>
                    <div className="flex justify-between font-semibold"><span>{hm(s.start)}</span><span className="text-ink-3">{s.appointments.length}/{s.bays}</span></div>
                    {(s.appointments as Any[]).map((a) => <div key={a.id} className="mt-1 truncate" title={`${a.carrier} · ${a.reg ?? ''}`}><Badge tone={a.status === 'MISSED' ? 'bad' : a.status === 'COMPLETED' ? 'good' : 'neutral'}>{a.stop === 'PICKUP' ? 'load' : 'unload'}</Badge> {a.trip_ref}</div>)}
                  </div>
                ))}
              </div>
            )}
          </Card>
        ))}
      </div>
      <AddDock open={add} onClose={() => setAdd(false)} />
    </Page>
  );
}

function DockToggle({ dock }: { dock: Any }) {
  const { can } = useAuth();
  const go = useAction(() => api.patch(`/api/v1/docks/${dock.id}`, { active: !dock.active }), { success: dock.active ? 'Dock paused — no new bookings' : 'Dock open for bookings', invalidate: [['docks']] });
  if (!can('shipment:create')) return null;
  return <Button size="sm" variant="ghost" loading={go.isPending} onClick={() => go.mutate(undefined)}>{dock.active ? 'Pause' : 'Resume'}</Button>;
}

function AddDock({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [f, setF] = useState({ placeCode: 'MAA', name: '', address: '', openFrom: '08:00', openTo: '20:00', slotMin: '60', bays: '2', handles: 'BOTH' });
  const go = useAction(() => api.post('/api/v1/docks', { ...f, address: f.address || undefined, slotMin: Number(f.slotMin), bays: Number(f.bays) }), { success: 'Dock published — carriers can book slots', invalidate: [['docks']], onSuccess: () => onClose() });
  return (
    <Modal open={open} onClose={onClose} title="Add dock" footer={<Button loading={go.isPending} disabled={f.name.trim().length < 2} onClick={() => go.mutate(undefined)}>Publish dock</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="City"><Select value={f.placeCode} onChange={(e) => setF({ ...f, placeCode: e.target.value })}>{PLACES.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</Select></Field>
        <Field label="Dock name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} placeholder="Plant 2 — gate B" /></Field>
        <Field label="Address (optional)" className="sm:col-span-2"><Input value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} /></Field>
        <Field label="Opens"><Input type="time" value={f.openFrom} onChange={(e) => setF({ ...f, openFrom: e.target.value })} /></Field>
        <Field label="Closes"><Input type="time" value={f.openTo} onChange={(e) => setF({ ...f, openTo: e.target.value })} /></Field>
        <Field label="Slot length"><Select value={f.slotMin} onChange={(e) => setF({ ...f, slotMin: e.target.value })}>{['30', '60', '90', '120'].map((m) => <option key={m} value={m}>{m} minutes</option>)}</Select></Field>
        <Field label="Bays (trucks at once)"><Input inputMode="numeric" value={f.bays} onChange={(e) => setF({ ...f, bays: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Handles"><Select value={f.handles} onChange={(e) => setF({ ...f, handles: e.target.value })}><option value="BOTH">Loading and unloading</option><option value="LOADING">Loading only</option><option value="UNLOADING">Unloading only</option></Select></Field>
      </div>
    </Modal>
  );
}
