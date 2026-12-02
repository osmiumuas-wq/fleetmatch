// Driver app: food at the legal break points, daily truck check and driving score.

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BedDouble, CheckCircle2, ClipboardCheck, Coffee, Flag, Gauge, Leaf, MapPin, Minus, ParkingSquare, Plus, ShieldCheck, Sparkles, TriangleAlert, Utensils } from 'lucide-react';
import { CUISINES, DIETS, HEALTH_PREFS } from '@fleetmatch/shared';
import { api } from '../../lib/api';
import { money, titleCase } from '../../lib/format';
import { Badge, Button, Empty, Loading, Modal, cx, useToast } from '../../components/ui';
import type { Key, Lang } from './i18n';

type Any = Record<string, any>;
type L = (k: Key) => string;
const hm = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });

// Indian food marks: green square for veg, brown triangle for non-veg; egg in amber, Jain in deep green.
function DietMark({ diet }: { diet: string }) {
  const c = diet === 'NON_VEG' ? 'border-red-800 text-red-800' : diet === 'EGG' ? 'border-amber-600 text-amber-600' : diet === 'JAIN' ? 'border-emerald-800 text-emerald-800' : 'border-green-700 text-green-700';
  return <span className={cx('inline-grid h-3.5 w-3.5 shrink-0 place-items-center rounded-[3px] border-[1.5px]', c)} aria-label={diet} title={titleCase(diet)}><span className={cx('block', diet === 'NON_VEG' ? 'h-0 w-0 border-x-[3.5px] border-b-[6px] border-x-transparent border-b-current' : 'h-1.5 w-1.5 rounded-full bg-current')} /></span>;
}

function HygieneBadge({ h, L }: { h: Any; L: L }) {
  if (h.badge === 'WARNING') return <Badge tone="bad"><TriangleAlert size={11} className="mr-0.5 inline" />{L('hygieneWarn')}</Badge>;
  if (h.badge === 'CLEAN') return <Badge tone="good"><Sparkles size={11} className="mr-0.5 inline" />{L('clean')} {h.score}</Badge>;
  return <Badge>{L('newPlace')}</Badge>;
}

export function FoodTab({ L, lang, geo }: { L: L; lang: Lang; geo: { lat: number | null; lon: number | null } }) {
  const [edit, setEdit] = useState(false);
  const [order, setOrder] = useState<{ outlet: Any; at: string | null } | null>(null);
  const [review, setReview] = useState<Any | null>(null);
  const q = useQuery({ queryKey: ['meal-plan'], queryFn: () => api.get<Any>(`/api/v1/driver/meal-plan${geo.lat !== null ? `?lat=${geo.lat}&lon=${geo.lon}` : ''}`), refetchInterval: 5 * 60_000 });
  if (q.isLoading) return <Loading />;
  const d = q.data;
  if (!d) return <Empty icon={<Utensils />} title={L('noFoodStops')} />;
  const a = d.allowance;
  const stops = d.stops as Any[];
  return (
    <div className="space-y-4">
      <section className="fm-rise rounded-2xl bg-gradient-to-br from-emerald-600 to-teal-700 p-4 text-white shadow-sm">
        {a.enabled ? (
          <>
            <div className="text-sm text-emerald-100">{L('mealAllowance')}</div>
            <div className="mt-0.5 text-3xl font-bold tabular">{money(a.leftTodayMinor)}</div>
            <div className="mt-2 h-2 overflow-hidden rounded-full bg-white/25"><div className="h-full rounded-full bg-white transition-[width] duration-700" style={{ width: `${a.dailyMinor ? Math.max(3, (100 * a.leftTodayMinor) / a.dailyMinor) : 0}%` }} /></div>
            <div className="mt-1 text-xs text-emerald-100">{money(a.spentTodayMinor)} / {money(a.dailyMinor)}</div>
          </>
        ) : <div className="text-sm">{L('noAllowance')}</div>}
        <button onClick={() => setEdit(true)} className="mt-3 flex w-full items-center justify-between rounded-xl bg-white/15 px-3 py-2 text-left text-sm transition-colors hover:bg-white/25">
          <span><span className="font-semibold">{L('yourTaste')}:</span> {L(d.profile.diet as Key)}{d.profile.cuisines.length ? ` · ${d.profile.cuisines.map(titleCase).join(', ')}` : ''}{d.profile.health.length ? ` · ${d.profile.health.map(titleCase).join(', ')}` : ''}</span>
          <span className="font-semibold underline">{L('edit')}</span>
        </button>
      </section>

      {d.trip && (
        <section className="space-y-3">
          {!stops.length && <Empty icon={<Utensils />} title={L('noFoodStops')} />}
          {stops.map((s, i) => {
            const Icon = s.kind === 'REST' ? BedDouble : s.kind === 'ARRIVAL' ? Flag : Coffee;
            return (
              <div key={s.at} className="fm-rise rounded-2xl border border-line bg-white p-3" style={{ animationDelay: `${i * 60}ms` }}>
                <div className="mb-2 flex items-center gap-2">
                  <span className="grid h-9 w-9 place-items-center rounded-xl bg-emerald-50 text-emerald-700"><Icon size={18} aria-hidden /></span>
                  <div className="min-w-0 flex-1"><div className="font-semibold">{hm(s.at)} · {L(s.meal as Key)}</div><div className="text-xs text-ink-3">{L(s.kind as Key)} · {s.km} {L('kmAhead')}</div></div>
                </div>
                {!s.outlets.length && <p className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900">{L('noOutletHere')}</p>}
                <ul className="space-y-2">{(s.outlets as Any[]).map((o) => <Outlet key={o.id} o={o} L={L} onOrder={() => setOrder({ outlet: o, at: s.kind === 'ARRIVAL' ? null : s.at })} readyAt={s.kind === 'ARRIVAL' ? null : hm(s.at)} />)}</ul>
              </div>
            );
          })}
        </section>
      )}

      {(!d.trip || !stops.length) && d.nearby.length > 0 && (
        <section>
          <h2 className="mb-2 text-base font-semibold">{L('nearNow')}</h2>
          <ul className="space-y-2">{(d.nearby as Any[]).map((o) => <Outlet key={o.id} o={o} L={L} onOrder={() => setOrder({ outlet: o, at: null })} readyAt={null} />)}</ul>
        </section>
      )}

      {d.recent.length > 0 && (
        <section>
          <h2 className="mb-2 text-base font-semibold">{L('myOrders')}</h2>
          <ul className="space-y-2">
            {(d.recent as Any[]).map((r) => (
              <li key={r.id} className="flex items-center justify-between gap-2 rounded-2xl border border-line bg-white p-3 text-sm">
                <div className="min-w-0"><div className="truncate font-medium">{r.outlet}</div><div className="text-xs text-ink-3">{r.ref} · {money(r.total_minor)} · {titleCase(r.status)}{r.scheduled_for ? ` · ${hm(r.scheduled_for)}` : ''}</div></div>
                {['COMPLETED', 'DISPATCHED'].includes(r.status) && !r.reviewed ? <Button size="sm" variant="secondary" onClick={() => setReview(r)}>{L('rateHygiene')}</Button> : r.reviewed ? <CheckCircle2 size={18} className="text-good" aria-label="Reviewed" /> : null}
              </li>
            ))}
          </ul>
        </section>
      )}
      <p className="px-1 text-xs text-ink-3">Clean scores come from drivers' reviews. FSSAI numbers are shown as listed by each outlet.</p>

      {edit && <TasteModal L={L} profile={d.profile} onClose={() => setEdit(false)} />}
      {order && <OrderSheet L={L} lang={lang} outlet={order.outlet} at={order.at} tripId={d.trip?.id ?? null} onClose={() => setOrder(null)} />}
      {review && <HygieneModal L={L} order={review} onClose={() => setReview(null)} />}
    </div>
  );
}

function Outlet({ o, L, onOrder, readyAt }: { o: Any; L: L; onOrder: () => void; readyAt: string | null }) {
  return (
    <li className="rounded-xl border border-line p-3 transition-shadow hover:shadow-md">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="truncate font-semibold">{o.name}</div>
          <div className="mt-1 flex flex-wrap items-center gap-1 text-xs">
            <HygieneBadge h={o.hygiene} L={L} />
            {o.homeMatch && <Badge tone="brand"><Leaf size={11} className="mr-0.5 inline" />{L('homeFood')}</Badge>}
            {o.amenities.includes('TRUCK_PARKING') && <Badge><ParkingSquare size={11} className="mr-0.5 inline" />{L('parking')}</Badge>}
            {o.eatRight && <Badge tone="good"><ShieldCheck size={11} className="mr-0.5 inline" />Eat Right</Badge>}
            {o.rating !== null && <span className="text-ink-3">{o.rating.toFixed(1)}★</span>}
          </div>
        </div>
        <a className="flex shrink-0 flex-col items-end text-xs font-semibold text-brand" href={`https://www.google.com/maps/dir/?api=1&destination=${o.lat},${o.lon}`} target="_blank" rel="noreferrer"><span className="flex items-center gap-1"><MapPin size={13} />{o.km} km</span>{o.shiftKm !== null && o.shiftKm !== undefined && Math.abs(o.shiftKm) >= 3 && <span className="font-normal text-ink-3">{Math.abs(o.shiftKm)} km {o.shiftKm < 0 ? L('earlier') : L('later')}</span>}</a>
      </div>
      <ul className="mt-2 space-y-1 text-sm">{(o.items as Any[]).slice(0, 3).map((it) => <li key={it.id} className="flex items-center gap-2"><DietMark diet={it.diet} /><span className="min-w-0 flex-1 truncate">{it.name}</span><span className="tabular text-ink-2">{money(it.priceMinor)}</span></li>)}</ul>
      <Button className="mt-2 w-full" size="sm" onClick={onOrder}>{readyAt ? `${L('orderFor')} ${readyAt}` : L('order' as Key)}</Button>
    </li>
  );
}

function TasteModal({ L, profile, onClose }: { L: L; profile: Any; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [p, setP] = useState({ diet: profile.diet as string, cuisines: profile.cuisines as string[], health: profile.health as string[] });
  const [busy, setBusy] = useState(false);
  const toggle = (k: 'cuisines' | 'health', v: string, max: number) => setP({ ...p, [k]: p[k].includes(v) ? p[k].filter((x) => x !== v) : p[k].length < max ? [...p[k], v] : p[k] });
  const save = async () => {
    setBusy(true);
    try { await api.put('/api/v1/driver/food-profile', p); void qc.invalidateQueries({ queryKey: ['meal-plan'] }); onClose(); } catch (e) { toast.error(e); } finally { setBusy(false); }
  };
  const chip = (on: boolean) => cx('rounded-full border px-3 py-1.5 text-sm transition-all active:scale-95', on ? 'border-emerald-600 bg-emerald-50 font-semibold text-emerald-800' : 'border-line');
  return (
    <Modal open onClose={onClose} title={L('yourTaste')} footer={<Button size="lg" className="w-full" loading={busy} onClick={() => void save()}>{L('save')}</Button>}>
      <div className="grid grid-cols-2 gap-2">{DIETS.map((dt) => <button key={dt} onClick={() => setP({ ...p, diet: dt })} className={cx(chip(p.diet === dt), 'flex items-center justify-center gap-2 rounded-xl py-3')}><DietMark diet={dt} />{L(dt as Key)}</button>)}</div>
      <div className="mt-4 mb-1 text-sm font-semibold">{L('homeFood')}</div>
      <div className="flex flex-wrap gap-1.5">{CUISINES.map((c) => <button key={c} onClick={() => toggle('cuisines', c, 6)} className={chip(p.cuisines.includes(c))}>{titleCase(c)}</button>)}</div>
      <div className="mt-4 mb-1 text-sm font-semibold">Health</div>
      <div className="flex flex-wrap gap-1.5">{HEALTH_PREFS.map((h) => <button key={h} onClick={() => toggle('health', h, 4)} className={chip(p.health.includes(h))}>{titleCase(h)}</button>)}</div>
    </Modal>
  );
}

function OrderSheet({ L, outlet, at, tripId, onClose }: { L: L; lang: Lang; outlet: Any; at: string | null; tripId: string | null; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const menu = useQuery({ queryKey: ['service', outlet.id], queryFn: () => api.get<Any>(`/api/v1/services/${outlet.id}`) });
  const [cart, setCart] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [placed, setPlaced] = useState<Any | null>(null);
  const matched = new Set((outlet.items as Any[]).map((i) => i.id));
  const items = ((menu.data?.offerings ?? []) as Any[]).filter((o) => o.available).sort((a, b) => Number(matched.has(b.id)) - Number(matched.has(a.id)));
  const total = items.reduce((s, o) => s + (cart[o.id] ?? 0) * Number(o.price_minor), 0);
  const place = async (paymentMethod: string) => {
    setBusy(true);
    try {
      const r = await api.post<Any>('/api/v1/orders', { servicePointId: outlet.id, lines: Object.entries(cart).filter(([, n]) => n > 0).map(([offeringId, qty]) => ({ offeringId, qty })), tripId: tripId ?? undefined, paymentMethod, scheduledFor: at ?? undefined, notes: at ? `Ready by ${hm(at)} — driver arriving on a break` : undefined });
      try { localStorage.setItem(`fm-order-code-${r.id}`, r.verificationCode); } catch { /* ignore */ }
      setPlaced(r);
      void qc.invalidateQueries({ queryKey: ['meal-plan'] });
    } catch (e) { toast.error(e); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} title={outlet.name}>
      {menu.isLoading ? <Loading /> : placed ? (
        <div className="fm-pop text-center">
          <CheckCircle2 size={44} className="mx-auto text-good" />
          <p className="mt-2 font-semibold">{placed.ref} · {money(placed.totalMinor)}</p>
          {at && <p className="text-sm text-ink-2">{L('orderFor')} {hm(at)}</p>}
          <p className="mt-3 text-sm text-ink-2">{L('codeHint')}</p>
          <div className="my-3 font-mono text-4xl font-bold tracking-[0.4em]">{placed.verificationCode}</div>
        </div>
      ) : (
        <>
          {at && <div className="mb-3 rounded-xl bg-emerald-50 px-3 py-2 text-sm text-emerald-900">{L('orderFor')} <b>{hm(at)}</b></div>}
          <ul className="divide-y divide-line">
            {items.map((o) => (
              <li key={o.id} className={cx('flex items-center justify-between gap-2 py-2.5', !matched.has(o.id) && 'opacity-60')}>
                <div className="flex min-w-0 items-center gap-2"><DietMark diet={o.attributes?.diet ?? 'NON_VEG'} /><div className="min-w-0"><div className="truncate font-medium">{o.name}</div><div className="text-xs text-ink-3">{money(o.price_minor)}</div></div></div>
                <div className="flex items-center gap-2">
                  <button className="grid h-10 w-10 place-items-center rounded-xl border border-line transition-transform active:scale-90" aria-label="Fewer" onClick={() => setCart({ ...cart, [o.id]: Math.max(0, (cart[o.id] ?? 0) - 1) })}><Minus size={16} /></button>
                  <span className="w-5 text-center font-semibold tabular">{cart[o.id] ?? 0}</span>
                  <button className="grid h-10 w-10 place-items-center rounded-xl border border-line transition-transform active:scale-90" aria-label="More" onClick={() => setCart({ ...cart, [o.id]: (cart[o.id] ?? 0) + 1 })}><Plus size={16} /></button>
                </div>
              </li>
            ))}
          </ul>
          <div className="mt-4 grid grid-cols-3 gap-2">
            <Button size="lg" onClick={() => void place('FLEET_ACCOUNT')} disabled={!total} loading={busy}>{money(total)}</Button>
            <Button size="lg" variant="secondary" onClick={() => void place('UPI')} disabled={!total || busy}>UPI</Button>
            <Button size="lg" variant="secondary" onClick={() => void place('CASH')} disabled={!total || busy}>{L('payCash')}</Button>
          </div>
          <p className="mt-2 text-xs text-ink-3">{L('payFleet')}: {money(total)}</p>
        </>
      )}
    </Modal>
  );
}

function HygieneModal({ L, order, onClose }: { L: L; order: Any; onClose: () => void }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [a, setA] = useState<Record<string, boolean | null>>({ foodFresh: null, waterSafe: null, toiletClean: null, feltUnwell: false });
  const [busy, setBusy] = useState(false);
  const ready = a.foodFresh !== null && a.waterSafe !== null && a.toiletClean !== null;
  const send = async () => {
    setBusy(true);
    try { await api.post(`/api/v1/orders/${order.id}/hygiene`, a); toast.success(L('thanks')); void qc.invalidateQueries({ queryKey: ['meal-plan'] }); onClose(); } catch (e) { toast.error(e); } finally { setBusy(false); }
  };
  return (
    <Modal open onClose={onClose} title={`${L('rateHygiene')} · ${order.outlet}`} footer={<Button size="lg" className="w-full" disabled={!ready} loading={busy} onClick={() => void send()}>{L('submit')}</Button>}>
      <div className="space-y-3">
        {(['foodFresh', 'waterSafe', 'toiletClean'] as const).map((k) => (
          <div key={k}>
            <div className="mb-1 text-sm font-medium">{L(k)}</div>
            <div className="grid grid-cols-2 gap-2">{[true, false].map((v) => <button key={String(v)} onClick={() => setA({ ...a, [k]: v })} className={cx('rounded-xl border py-3 font-semibold transition-all active:scale-95', a[k] === v ? (v ? 'border-green-600 bg-green-50 text-green-800' : 'border-red-600 bg-red-50 text-red-800') : 'border-line')}>{L(v ? 'yes' : 'no')}</button>)}</div>
          </div>
        ))}
        <label className="flex items-center gap-3 rounded-xl border border-line p-3"><input type="checkbox" className="h-5 w-5" checked={!!a.feltUnwell} onChange={(e) => setA({ ...a, feltUnwell: e.target.checked })} /><span className="text-sm">{L('feltUnwell')}</span></label>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- daily walk-around check
export function DailyCheck({ L, lang }: { L: L; lang: Lang }) {
  const qc = useQueryClient();
  const toast = useToast();
  const q = useQuery({ queryKey: ['driver-inspection'], queryFn: () => api.get<Any>('/api/v1/driver/inspection') });
  const [open, setOpen] = useState(false);
  const [ans, setAns] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Any | null>(null);
  const d = q.data;
  if (!d?.vehicle) return null;
  const items = d.items as Any[];
  const send = async () => {
    setBusy(true);
    try {
      const r = await api.post<Any>('/api/v1/driver/inspections', { items: items.map((i) => ({ code: i.code, ok: ans[i.code] !== false })) });
      setResult(r);
      void qc.invalidateQueries({ queryKey: ['driver-inspection'] });
    } catch (e) { toast.error(e); } finally { setBusy(false); }
  };
  const close = () => { setOpen(false); setResult(null); setAns({}); };
  return (
    <>
      {d.dueToday ? (
        <button onClick={() => setOpen(true)} className="fm-rise flex w-full items-center gap-3 rounded-2xl border-2 border-dashed border-sky-400 bg-sky-50 p-4 text-left transition-transform active:scale-[0.99]">
          <ClipboardCheck size={28} className="shrink-0 text-sky-700" aria-hidden />
          <div><div className="font-semibold text-sky-900">{L('check')} · {d.vehicle.regNo}</div><div className="text-sm text-sky-800">{L('checkHint')}</div></div>
        </button>
      ) : (
        <div className="flex items-center gap-2 rounded-2xl bg-green-50 px-4 py-2 text-sm text-green-900"><CheckCircle2 size={16} aria-hidden />{L('checkDone')}{d.last?.defects ? ` · ${d.last.defects} ${L('problem').toLowerCase()}` : ''}</div>
      )}
      <Modal open={open} onClose={close} title={`${L('check')} · ${d.vehicle.regNo}`} footer={result ? <Button size="lg" className="w-full" onClick={close}>OK</Button> : <Button size="lg" className="w-full" loading={busy} onClick={() => void send()}>{L('submit')}</Button>}>
        {result ? (
          <div className={cx('fm-pop rounded-2xl p-4 text-center', result.safeToDrive ? 'bg-green-50 text-green-900' : 'bg-red-50 text-red-900')}>
            {result.safeToDrive ? <CheckCircle2 size={40} className="mx-auto" /> : <TriangleAlert size={40} className="mx-auto" />}
            <div className="mt-2 font-semibold">{result.safeToDrive ? L('allOk') : L('doNotDrive')}</div>
          </div>
        ) : (
          <ul className="space-y-2">
            {items.map((i) => (
              <li key={i.code} className="rounded-xl border border-line p-2.5">
                <div className="mb-1.5 flex items-start gap-1.5 text-sm font-medium">{i.critical && <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-critical" aria-label="Safety critical" />}{i[lang] ?? i.en}</div>
                <div className="grid grid-cols-2 gap-2">
                  <button onClick={() => setAns({ ...ans, [i.code]: true })} className={cx('rounded-lg border py-2 text-sm font-semibold transition-all active:scale-95', ans[i.code] !== false ? 'border-green-600 bg-green-50 text-green-800' : 'border-line')}>{L('allOk')}</button>
                  <button onClick={() => setAns({ ...ans, [i.code]: false })} className={cx('rounded-lg border py-2 text-sm font-semibold transition-all active:scale-95', ans[i.code] === false ? 'border-red-600 bg-red-50 text-red-800' : 'border-line')}>{L('problem')}</button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </Modal>
    </>
  );
}

// ---------------------------------------------------------------- driving score
export function MyScore({ L }: { L: L }) {
  const q = useQuery({ queryKey: ['driver-scorecard'], queryFn: () => api.get<Any>('/api/v1/driver/scorecard') });
  const s = q.data;
  if (!s) return null;
  const tone = s.score >= 85 ? 'text-green-700' : s.score >= 70 ? 'text-sky-700' : s.score >= 55 ? 'text-amber-700' : 'text-red-700';
  return (
    <section className="fm-rise rounded-2xl border border-line bg-white p-4">
      <div className="flex items-center justify-between"><div className="flex items-center gap-2 font-semibold"><Gauge size={18} aria-hidden />{L('myScore')}</div><div className={cx('text-3xl font-bold tabular', tone)}>{s.score}<span className="text-base text-ink-3">/100</span></div></div>
      <div className="mt-3 grid grid-cols-4 gap-2 text-center text-xs">
        {([['speed', 25], ['smooth', 15], ['rest', 15], ['onTime', 15]] as const).map(([k, max]) => (
          <div key={k}><div className="mx-auto mb-1 h-1.5 overflow-hidden rounded-full bg-slate-200"><div className="h-full rounded-full bg-sky-600 transition-[width] duration-700" style={{ width: `${(100 * s.parts[k]) / max}%` }} /></div>{titleCase(k)}</div>
        ))}
      </div>
      {s.tips.length > 0 && <ul className="mt-3 list-disc space-y-1 pl-5 text-sm text-ink-2">{(s.tips as string[]).slice(0, 2).map((t) => <li key={t}>{t}</li>)}</ul>}
    </section>
  );
}
