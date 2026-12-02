// Driver super-app (PWA): offline-first trip execution with a signed evidence chain, SOS, help nearby,
// income & expense manager, family connect and jobs. Designed for one-handed use: at most three big actions
// per screen, plain words in the driver's language, and no typing while the truck is moving.

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { BadgeCheck, Briefcase, Camera, CheckCircle2, CloudOff, Home, IndianRupee, Languages, LifeBuoy, LogOut, MapPin, Minus, Moon, Octagon, Phone, Plus, RefreshCw, ShieldAlert, Siren, Snowflake, ThumbsDown, ThumbsUp, Trash2, User, Users, Utensils } from 'lucide-react';
import { HALT_REASONS, offlineDeliveryCode } from '@fleetmatch/shared';
import { api, ApiError, errorMessage } from '../../lib/api';
import { useAuth, type Me } from '../../lib/auth';
import { appendEvidence, dismissQuarantined, ensureDeviceKey, outbox, photoQuality, randomNonce, syncOutbox, type OutboxEntry, type TripChainInfo } from '../../lib/driver-chain';
import { ago, dateTime, km, money, titleCase } from '../../lib/format';
import { Badge, Button, Empty, Field, Input, Loading, Modal, Select, cx, switchView, useToast } from '../../components/ui';
import { HALT_LABEL, t as tr, type Key, type Lang } from './i18n';
import { DailyCheck, FoodTab, MyScore } from './Food';
import { VoiceButton } from './Voice';

type Any = Record<string, any>;
const MOVING_KMH = 15;
const ACTIVE = ['DISPATCH_CLEARED', 'EN_ROUTE_PICKUP', 'AT_PICKUP_LOADING', 'IN_TRANSIT', 'UNLOADING_DOCK'];

function useLang(me: Me | null): [Lang, (l: Lang) => void] {
  const initial = (() => {
    try {
      const s = localStorage.getItem('fm-driver-lang');
      if (s === 'en' || s === 'hi' || s === 'ta') return s;
    } catch { /* storage unavailable */ }
    const l = me?.user.locale;
    return l === 'hi' || l === 'ta' ? l : 'en';
  })();
  const [lang, setLang] = useState<Lang>(initial);
  return [lang, (l) => { setLang(l); try { localStorage.setItem('fm-driver-lang', l); } catch { /* ignore */ } }];
}

export default function DriverApp() {
  const { me, loading } = useAuth();
  const [lang, setLang] = useLang(me);
  if (loading) return <Loading label="Starting…" className="h-full" />;
  if (!me || me.role !== 'DRIVER' || !me.driverId) return <OtpLogin lang={lang} setLang={setLang} me={me} />;
  return <DriverShell me={me} lang={lang} setLang={setLang} />;
}

// ---------------------------------------------------------------- sign-in (OTP)
function LangSwitch({ lang, setLang, dark }: { lang: Lang; setLang: (l: Lang) => void; dark?: boolean }) {
  return (
    <div className="flex gap-1" role="group" aria-label="Language">
      {(['en', 'hi', 'ta'] as Lang[]).map((l) => (
        <button key={l} onClick={() => setLang(l)} className={cx('rounded-full px-3 py-1 text-sm', lang === l ? (dark ? 'bg-white text-ink' : 'bg-ink text-white') : dark ? 'text-slate-300' : 'text-ink-3')}>{l === 'en' ? 'EN' : l === 'hi' ? 'हि' : 'த'}</button>
      ))}
    </div>
  );
}

function OtpLogin({ lang, setLang, me }: { lang: Lang; setLang: (l: Lang) => void; me: Me | null }) {
  const { refresh, logout } = useAuth();
  const [phone, setPhone] = useState('+91 90000 00001');
  const [code, setCode] = useState('');
  const [sent, setSent] = useState<Any | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const norm = phone.replace(/[^\d+]/g, '');
  const request = async () => {
    setBusy(true);
    setErr(null);
    try {
      setSent(await api.post('/api/v1/auth/otp/request', { phone: norm }));
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const verify = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api.post('/api/v1/auth/otp/verify', { phone: norm, code });
      await refresh();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex min-h-full flex-col bg-navy px-5 py-6 text-white">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2"><img src="/icon.svg" alt="" className="h-8 w-8" /><span className="text-lg font-semibold">{tr(lang, 'appName')}</span></div>
        <LangSwitch lang={lang} setLang={setLang} dark />
      </div>
      <div className="mx-auto mt-12 w-full max-w-sm">
        {me && me.role !== 'DRIVER' ? (
          <div className="rounded-2xl bg-white p-5 text-ink">
            <p className="text-sm">You are signed in as {me.user.name} ({me.org.name}). The driver app needs a driver login.</p>
            <div className="mt-4 flex gap-2"><a href="/" className="flex-1"><Button variant="secondary" className="w-full">Back to portal</Button></a><Button className="flex-1" onClick={() => void logout()}>Sign out</Button></div>
          </div>
        ) : (
          <div className="space-y-4 rounded-2xl bg-white p-5 text-ink">
            <Field label={tr(lang, 'phone')}><Input className="h-14 text-xl" inputMode="tel" value={phone} onChange={(e) => setPhone(e.target.value)} disabled={!!sent} /></Field>
            {sent && (
              <>
                <Field label={tr(lang, 'otp')} hint={`Sent to ${sent.maskedPhone}`}><Input className="h-14 text-center font-mono text-2xl tracking-[0.4em]" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} autoFocus /></Field>
                {sent.devCode && <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">Demo mode: your OTP is <strong className="font-mono">{sent.devCode}</strong></p>}
              </>
            )}
            {err && <p className="text-sm text-critical" role="alert">{err}</p>}
            {!sent
              ? <Button size="lg" className="w-full" onClick={() => void request()} loading={busy} disabled={norm.length < 10}>{tr(lang, 'sendOtp')}</Button>
              : <Button size="lg" className="w-full" onClick={() => void verify()} loading={busy} disabled={code.length !== 6}>{tr(lang, 'signIn')}</Button>}
          </div>
        )}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- shell
type Tab = 'trip' | 'food' | 'help' | 'money' | 'me';

function DriverShell({ me, lang, setLang }: { me: Me; lang: Lang; setLang: (l: Lang) => void }) {
  const L = useCallback((k: Key) => tr(lang, k), [lang]);
  const qc = useQueryClient();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('trip');
  const [sos, setSos] = useState(false);
  const consents = useQuery({ queryKey: ['consents'], queryFn: () => api.get<Any[]>('/api/v1/privacy/consents') });
  const locationOk = (consents.data ?? []).some((c) => c.purpose === 'LOCATION_TRACKING' && c.granted);
  const home = useQuery({ queryKey: ['driver-home'], queryFn: () => api.get<Any>('/api/v1/driver/home'), refetchInterval: 20_000, enabled: locationOk });
  const assignments = useQuery({ queryKey: ['driver-assignments'], queryFn: () => api.get<Any>('/api/v1/driver/assignments'), refetchInterval: 30_000, enabled: locationOk });
  const [box, setBox] = useState<OutboxEntry[]>([]);
  const [online, setOnline] = useState(navigator.onLine);
  const geo = useGeo(locationOk);

  const refreshBox = useCallback(async () => setBox(await outbox().catch(() => [])), []);
  const sync = useCallback(async (announce = false) => {
    const r = await syncOutbox();
    await refreshBox();
    if (r.accepted || r.quarantined) {
      void qc.invalidateQueries({ queryKey: ['driver-home'] });
      void qc.invalidateQueries({ queryKey: ['driver-assignments'] });
    }
    for (const e of r.errors) toast.error(e);
    if (r.quarantined) toast.error(L('reshoot'));
    if (announce && !r.offline && !r.errors.length) toast.success(L('synced'));
    return r;
  }, [qc, refreshBox, toast, L]);

  useEffect(() => {
    if (!locationOk) return;
    void ensureDeviceKey(me.driverId!).catch(() => undefined);
    void sync();
    const h = setInterval(() => void sync(), 20_000);
    const on = () => { setOnline(true); void sync(); };
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => { clearInterval(h); window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, [locationOk, me.driverId, sync]);

  const active = home.data?.activeTrip ?? null;
  const chain: (TripChainInfo & { podSessionSecret?: string }) | null = useMemo(() => {
    const a = (assignments.data?.trips ?? []).find((x: Any) => x.id === active?.id);
    return a ? { id: a.id, deviceSessionSeq: a.deviceSessionSeq, fencingToken: a.fencingToken, serverChain: a.serverChain, podSessionSecret: a.podSessionSecret } : null;
  }, [assignments.data, active?.id]);

  useTelemetry(active && ACTIVE.includes(active.state) ? active.id : null, geo);

  const moving = (geo.speedKmh ?? 0) > MOVING_KMH;

  if (consents.isLoading) return <Loading className="h-full" />;
  if (!locationOk) return <Consent lang={lang} setLang={setLang} onDone={() => void consents.refetch()} />;

  const pending = box.filter((e) => e.status === 'PENDING').length;
  const record = async (eventType: string, payload: Record<string, unknown>, media?: Blob | null) => {
    if (!chain) return toast.error('Trip data is still loading — try again in a moment');
    try {
      await appendEvidence(me.driverId!, chain, eventType, payload, { lat: geo.lat, lon: geo.lon, media });
      await refreshBox();
      const r = await sync();
      if (r.offline) toast.info(L('offline'));
      else if (!r.errors.length && !r.quarantined) toast.success(`${titleCase(eventType)} ✓`);
    } catch (e) {
      toast.error(e);
    }
  };

  return (
    <div className="mx-auto flex h-full max-w-md flex-col bg-canvas">
      <header className="flex items-center justify-between gap-2 bg-navy px-4 py-3 text-white">
        <div className="min-w-0"><div className="truncate text-base font-semibold">{me.user.name}</div><div className="truncate text-xs text-slate-400">{me.org.name}</div></div>
        <div className="flex shrink-0 items-center gap-2">
        <VoiceButton lang={lang} ctx={{ tripId: active?.id ?? null, lat: geo.lat, lon: geo.lon }} onResult={(r) => { if (r.sos) setSos(true); if (r.tab && !r.sos) switchView(() => setTab(r.tab!)); }} />
        <button onClick={() => void sync(true)} className={cx('flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs', !online ? 'bg-amber-500/20 text-amber-200' : pending ? 'bg-sky-500/20 text-sky-200' : 'bg-green-500/20 text-green-200')} aria-label="Sync now">
          {!online ? <CloudOff size={14} /> : pending ? <RefreshCw size={14} /> : <CheckCircle2 size={14} />}
          <span className={!online || pending ? undefined : 'sr-only'}>{!online ? L('offline') : pending ? `${pending} ${L('pending')}` : L('synced')}</span>
        </button>
        </div>
      </header>
      <main key={tab} className="fm-page scroll-thin relative min-h-0 flex-1 overflow-y-auto px-4 pb-28 pt-4">
        {tab === 'trip' && <TripTab L={L} lang={lang} home={home.data} loading={home.isLoading} chain={chain} record={record} box={box} refreshBox={refreshBox} />}
        {tab === 'food' && <FoodTab L={L} lang={lang} geo={geo} />}
        {tab === 'help' && <HelpTab L={L} home={home.data} geo={geo} tripId={active?.id ?? null} />}
        {tab === 'money' && <MoneyTab L={L} tripId={active?.id ?? null} />}
        {tab === 'me' && <MeTab L={L} lang={lang} setLang={setLang} home={home.data} />}
        {moving && tab !== 'help' && (
          <div className="absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 bg-navy/95 p-8 text-center text-white">
            <ShieldAlert size={48} className="text-amber-300" aria-hidden />
            <div className="text-xl font-semibold">{L('driving')}</div>
            <div className="text-sm text-slate-300">{Math.round(geo.speedKmh ?? 0)} km/h</div>
          </div>
        )}
      </main>
      <button onClick={() => setSos(true)} className="fixed bottom-20 right-4 z-30 grid h-16 w-16 place-items-center rounded-full bg-critical text-white shadow-xl ring-4 ring-red-200 sm:right-[calc(50%-14rem+1rem)]" aria-label="SOS emergency">
        <span className="text-base font-bold">{L('sos')}</span>
      </button>
      <nav className="fixed inset-x-0 bottom-0 z-20 mx-auto grid max-w-md grid-cols-5 border-t border-line bg-white pb-[env(safe-area-inset-bottom)]">
        {([['trip', Home, 'trip'], ['food', Utensils, 'food'], ['help', LifeBuoy, 'help'], ['money', IndianRupee, 'money'], ['me', User, 'me']] as Array<[Tab, typeof Home, Key]>).map(([k, I, label]) => (
          <button key={k} onClick={() => switchView(() => setTab(k))} className={cx('flex flex-col items-center gap-0.5 py-2.5 text-xs transition-colors active:scale-95', tab === k ? 'font-semibold text-ink' : 'text-ink-3')} aria-current={tab === k ? 'page' : undefined}>
            <I size={22} aria-hidden />{L(label)}
          </button>
        ))}
      </nav>
      <SosModal open={sos} onClose={() => setSos(false)} L={L} geo={geo} />
    </div>
  );
}

// ---------------------------------------------------------------- consent (DPDP)
function Consent({ lang, setLang, onDone }: { lang: Lang; setLang: (l: Lang) => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const toast = useToast();
  const agree = async () => {
    setBusy(true);
    try {
      await api.post('/api/v1/privacy/consents', { purpose: 'LOCATION_TRACKING', granted: true, noticeVersion: 'dpdp-v1', locale: lang, method: 'APP' });
      onDone();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mx-auto flex min-h-full max-w-md flex-col bg-navy px-5 py-6 text-white">
      <div className="flex justify-end"><LangSwitch lang={lang} setLang={setLang} dark /></div>
      <div className="mt-8 rounded-2xl bg-white p-6 text-ink">
        <BadgeCheck size={36} className="text-brand" aria-hidden />
        <h1 className="mt-3 text-xl font-semibold">{tr(lang, 'consentTitle')}</h1>
        <p className="mt-3 text-base leading-relaxed text-ink-2">{tr(lang, 'consentBody')}</p>
        <Button size="lg" className="mt-6 w-full" onClick={() => void agree()} loading={busy}>{tr(lang, 'agree')}</Button>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- location & telemetry
interface Geo { lat: number | null; lon: number | null; speedKmh: number | null; accuracy: number | null; at: number | null }

function useGeo(enabled: boolean): Geo {
  const [g, setG] = useState<Geo>({ lat: null, lon: null, speedKmh: null, accuracy: null, at: null });
  useEffect(() => {
    if (!enabled || !('geolocation' in navigator)) return;
    const id = navigator.geolocation.watchPosition(
      (p) => setG({ lat: p.coords.latitude, lon: p.coords.longitude, speedKmh: p.coords.speed === null ? null : p.coords.speed * 3.6, accuracy: p.coords.accuracy, at: p.timestamp }),
      () => undefined,
      { enableHighAccuracy: true, maximumAge: 15_000, timeout: 30_000 },
    );
    return () => navigator.geolocation.clearWatch(id);
  }, [enabled]);
  return g;
}

// Buffers a ping every 30 s and flushes every 2 min; pings survive short outages in memory.
function useTelemetry(tripId: string | null, geo: Geo) {
  const buf = useRef<Array<{ lat: number; lon: number; recordedAt: string; speedKmh?: number; accuracyM?: number }>>([]);
  const last = useRef(0);
  useEffect(() => {
    if (!tripId || geo.lat === null || geo.lon === null || !geo.at) return;
    if (geo.at - last.current < 30_000) return;
    last.current = geo.at;
    buf.current.push({ lat: geo.lat, lon: geo.lon, recordedAt: new Date(geo.at).toISOString(), ...(geo.speedKmh !== null ? { speedKmh: Math.round(geo.speedKmh) } : {}), ...(geo.accuracy !== null ? { accuracyM: Math.round(geo.accuracy) } : {}) });
    if (buf.current.length > 400) buf.current.splice(0, buf.current.length - 400);
  }, [tripId, geo]);
  useEffect(() => {
    if (!tripId) return;
    const flush = async () => {
      if (!buf.current.length || !navigator.onLine) return;
      const points = buf.current.splice(0, buf.current.length);
      try {
        await api.post(`/api/v1/trips/${tripId}/telemetry`, { points, source: 'APP' });
      } catch {
        buf.current.unshift(...points);
      }
    };
    const h = setInterval(() => void flush(), 120_000);
    return () => { clearInterval(h); void flush(); };
  }, [tripId]);
}

// ---------------------------------------------------------------- trip tab
function BigAction({ icon, children, onClick, tone = 'primary', disabled }: { icon: ReactNode; children: ReactNode; onClick: () => void; tone?: 'primary' | 'secondary' | 'success'; disabled?: boolean }) {
  return (
    <button onClick={onClick} disabled={disabled} className={cx('flex h-16 w-full items-center gap-3 rounded-2xl px-5 text-left text-lg font-semibold shadow-sm transition-transform active:scale-[0.98] disabled:opacity-40', tone === 'primary' ? 'bg-ink text-white' : tone === 'success' ? 'bg-green-700 text-white' : 'border border-line bg-white text-ink')}>
      <span aria-hidden>{icon}</span>{children}
    </button>
  );
}

function TripTab({ L, lang, home, loading, chain, record, box, refreshBox }: { L: (k: Key) => string; lang: Lang; home: Any | undefined; loading: boolean; chain: (TripChainInfo & { podSessionSecret?: string }) | null; record: (e: string, p: Record<string, unknown>, m?: Blob | null) => Promise<void>; box: OutboxEntry[]; refreshBox: () => Promise<void> }) {
  const photo = useRef<HTMLInputElement>(null);
  const [photoEvent, setPhotoEvent] = useState<string>('LOAD_PHOTO');
  const [seal, setSeal] = useState(false);
  const [halt, setHalt] = useState(false);
  const [code, setCode] = useState<{ nonce: string; code: string } | null>(null);
  const [busy, setBusy] = useState(false);
  if (loading) return <Loading />;
  const trip = home?.activeTrip;
  if (!trip) return <Empty icon={<Home />} title={L('noTrip')} body={L('noTripBody')} />;
  const load = trip.load ?? {};
  const takePhoto = (ev: string) => { setPhotoEvent(ev); photo.current?.click(); };
  const onPhoto = async (f: File | undefined) => {
    if (!f) return;
    setBusy(true);
    const q = await photoQuality(f);
    await record(photoEvent, { photoQuality: q, capturedAt: new Date().toISOString() }, f);
    setBusy(false);
    if (photo.current) photo.current.value = '';
  };
  const step = async (ev: string, payload: Record<string, unknown> = {}) => { setBusy(true); await record(ev, payload); setBusy(false); };
  const showCode = async () => {
    if (!chain?.podSessionSecret) return;
    const nonce = randomNonce(4);
    setCode({ nonce, code: await offlineDeliveryCode(chain.podSessionSecret, trip.id, nonce) });
    void record('POD_OFFLINE_CODE', { nonce });
  };
  const quarantined = [...(trip.quarantine ?? []).map((q: Any) => ({ key: q.id, eventType: q.event_type, reason: q.quarantine_reason, local: false })), ...box.filter((e) => e.status === 'QUARANTINED' && e.tripId === trip.id).map((e) => ({ key: e.key, eventType: e.body.eventType, reason: e.reason, local: true }))];
  const state: string = trip.state;
  return (
    <div className="space-y-4">
      {trip.redLegalHold && (
        <div className="flex items-start gap-3 rounded-2xl bg-critical p-4 text-white" role="alert"><ShieldAlert size={28} className="shrink-0" aria-hidden /><div className="text-lg font-semibold leading-snug">{L('redHold')}</div></div>
      )}
      <section className="rounded-2xl border border-line bg-white p-4">
        <div className="flex items-center justify-between gap-2"><span className="text-sm font-medium text-ink-3">{trip.ref}</span><Badge tone="brand">{titleCase(state)}</Badge></div>
        <div className="mt-2 text-xl font-semibold leading-tight">{load.origin?.name} → {load.destination?.name}</div>
        <div className="mt-1 text-sm text-ink-3">{load.weightKg ? `${(load.weightKg / 1000).toFixed(1)} t` : ''} {load.cargoType ? `· ${titleCase(load.cargoType)}` : ''} {load.distanceKm ? `· ${km(load.distanceKm)}` : ''}</div>
        {trip.etaAt && <div className="mt-2 text-sm">ETA <strong>{dateTime(trip.etaAt)}</strong></div>}
        <div className="mt-3 h-2 overflow-hidden rounded-full bg-slate-200"><div className="h-full rounded-full bg-sky-600" style={{ width: `${Math.max(2, Number(trip.progressPct ?? 0))}%` }} /></div>
      </section>
      <DailyCheck L={L} lang={lang} />
      <FatigueBanner L={L} />
      {Array.isArray(load.tempRange) && <ReeferCard L={L} tripId={trip.id} range={load.tempRange} />}
      <RoutePlanCard L={L} tripId={trip.id} state={state} />
      <PapersButton L={L} />
      <CheckpointButton L={L} lang={lang} />
      {quarantined.length > 0 && (
        <section className="space-y-2">
          {quarantined.map((q) => (
            <div key={q.key} className="flex items-center justify-between gap-2 rounded-2xl border border-amber-300 bg-amber-50 p-3 text-sm">
              <div className="min-w-0"><div className="font-semibold text-amber-900">{L('reshoot')}</div><div className="truncate text-xs text-amber-800">{titleCase(q.eventType)} · {q.reason}</div></div>
              <div className="flex gap-1">
                {['LOAD_PHOTO', 'UNLOAD_PHOTO', 'POD_PAPER_LR'].includes(q.eventType) && <Button size="sm" onClick={() => takePhoto(q.eventType)} icon={<Camera size={14} />}>Retake</Button>}
                {q.local && <Button size="sm" variant="ghost" aria-label="Dismiss" onClick={() => void dismissQuarantined(q.key).then(refreshBox)}><Trash2 size={14} /></Button>}
              </div>
            </div>
          ))}
        </section>
      )}
      <section className="space-y-3">
        {['AWARDED_PENDING_COMPLIANCE', 'COMPLIANCE_HOLD'].includes(state) && <div className="rounded-2xl bg-amber-50 p-4 text-base font-medium text-amber-900">{L('waitingClearance')}</div>}
        {state === 'DISPATCH_CLEARED' && <BigAction icon={<MapPin size={24} />} onClick={() => void step('TRIP_STARTED')} disabled={busy}>{L('startTrip')}</BigAction>}
        {state === 'EN_ROUTE_PICKUP' && <BigAction icon={<MapPin size={24} />} onClick={() => void step('ARRIVED_PICKUP')} disabled={busy}>{L('arrivedPickup')}</BigAction>}
        {state === 'AT_PICKUP_LOADING' && (
          <>
            <BigAction icon={<Camera size={24} />} tone="secondary" onClick={() => takePhoto('LOAD_PHOTO')} disabled={busy}>{L('loadPhoto')}</BigAction>
            <BigAction icon={<BadgeCheck size={24} />} tone="secondary" onClick={() => setSeal(true)} disabled={busy}>{L('seal')}</BigAction>
            <BigAction icon={<MapPin size={24} />} onClick={() => void step('GATE_OUT')} disabled={busy || trip.redLegalHold}>{L('gateOut')}</BigAction>
          </>
        )}
        {state === 'IN_TRANSIT' && (
          <>
            <BigAction icon={<MapPin size={24} />} onClick={() => void step('ARRIVED_DELIVERY')} disabled={busy}>{L('arrivedDelivery')}</BigAction>
            <BigAction icon={<ShieldAlert size={24} />} tone="secondary" onClick={() => setHalt(true)} disabled={busy}>{L('halt')}</BigAction>
          </>
        )}
        {state === 'UNLOADING_DOCK' && (
          <>
            <BigAction icon={<BadgeCheck size={24} />} tone="success" onClick={() => void showCode()} disabled={!chain?.podSessionSecret}>{L('deliveryCode')}</BigAction>
            <BigAction icon={<Camera size={24} />} tone="secondary" onClick={() => takePhoto('POD_PAPER_LR')} disabled={busy}>{L('lrPhoto')}</BigAction>
          </>
        )}
        {busy && <Loading label="Saving…" className="py-2" />}
      </section>
      <input ref={photo} type="file" accept="image/*" capture="environment" className="hidden" onChange={(e) => void onPhoto(e.target.files?.[0])} />
      {(home?.roadReports ?? []).length > 0 && (
        <section className="rounded-2xl border border-line bg-white p-4">
          <div className="mb-2 text-sm font-semibold">{L('roadReports')}</div>
          <ul className="space-y-1.5 text-sm">{(home!.roadReports as Any[]).map((r) => <li key={r.id} className="flex justify-between gap-2"><span>{titleCase(r.kind)}{r.note ? ` · ${r.note}` : ''}</span><span className="shrink-0 text-xs text-ink-3">{ago(r.created_at)}</span></li>)}</ul>
        </section>
      )}
      <SealModal open={seal} onClose={() => setSeal(false)} L={L} onSave={(s, n) => { setSeal(false); void step('SEAL_RECORDED', { seal: s, packages: n }); }} />
      <Modal open={halt} onClose={() => setHalt(false)} title={L('halt')}>
        <div className="grid grid-cols-2 gap-3">
          {HALT_REASONS.map((h) => (
            <button key={h} onClick={() => { setHalt(false); void step('HALT_REASON', { reason: h }); }} className="h-20 rounded-2xl border border-line bg-white px-3 text-base font-semibold active:bg-slate-100">{HALT_LABEL[h]?.[lang] ?? titleCase(h)}</button>
          ))}
        </div>
      </Modal>
      <Modal open={!!code} onClose={() => setCode(null)} title={L('deliveryCode')}>
        <p className="text-sm text-ink-2">The receiver types this on their delivery page when there is no signal at the dock.</p>
        <div className="my-5 text-center"><div className="font-mono text-5xl font-bold tracking-[0.3em]">{code?.code}</div><div className="mt-2 text-sm text-ink-3">Reference <span className="font-mono font-semibold">{code?.nonce}</span></div></div>
      </Modal>
    </div>
  );
}

function SealModal({ open, onClose, onSave, L }: { open: boolean; onClose: () => void; onSave: (seal: string, packages: number | null) => void; L: (k: Key) => string }) {
  const [s, setS] = useState('');
  const [n, setN] = useState('');
  return (
    <Modal open={open} onClose={onClose} title={L('seal')} footer={<Button size="lg" onClick={() => { onSave(s.trim().toUpperCase(), n ? Number(n) : null); setS(''); setN(''); }} disabled={s.trim().length < 3}>{L('save')}</Button>}>
      <div className="space-y-3">
        <Field label={L('seal')}><Input className="h-14 font-mono text-xl uppercase" value={s} onChange={(e) => setS(e.target.value)} autoFocus /></Field>
        <Field label="Packages (optional)"><Input className="h-14 text-xl" inputMode="numeric" value={n} onChange={(e) => setN(e.target.value.replace(/\D/g, ''))} /></Field>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- show papers (checkpoint wallet)
function PapersButton({ L }: { L: (k: Key) => string }) {
  const [open, setOpen] = useState(false);
  const q = useQuery({ queryKey: ['driver-papers'], queryFn: () => api.get<Any>('/api/v1/driver/papers'), enabled: open });
  const tone = (s: string) => (s === 'OK' ? 'good' : s === 'EXPIRED' || s === 'BLOCKED' ? 'bad' : s === 'EXPIRING' || s === 'MISSING' ? 'warn' : 'neutral') as 'good' | 'bad' | 'warn' | 'neutral';
  const d = q.data;
  return (
    <>
      <button onClick={() => setOpen(true)} className="flex w-full items-center justify-between rounded-2xl border border-line bg-white px-4 py-3 text-left">
        <span className="flex items-center gap-2 text-base font-semibold"><BadgeCheck size={20} className="text-brand" aria-hidden />{L('papers')}</span>
        <span className="text-xs text-ink-3">EWB · LR · RC · DL</span>
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title={L('papers')}>
        <p className="mb-3 text-sm text-ink-3">{L('papersHint')}</p>
        {q.isLoading ? <Loading /> : !d?.trip ? <Empty title={L('noTrip')} /> : (
          <div className="space-y-3">
            <div className="rounded-2xl bg-navy p-4 text-white">
              <div className="text-xs text-slate-300">{d.trip.vehicle} · {d.trip.lr}</div>
              <div className="mt-1 text-xs text-slate-300">E-way bill</div>
              <div className="font-mono text-2xl font-bold tracking-wider">{d.trip.ewb?.number ?? '—'}</div>
              {d.trip.ewb?.validUntil && <div className="text-xs text-slate-300">valid until {dateTime(d.trip.ewb.validUntil)}</div>}
              {d.trip.hazmat && <div className="mt-2 rounded-lg bg-orange-600 px-2 py-1 text-xs font-semibold">Dangerous goods · {d.trip.hazmat}</div>}
            </div>
            <ul className="divide-y divide-line rounded-2xl border border-line bg-white">
              {(d.items as Any[]).map((i) => (
                <li key={i.code} className="flex items-center justify-between gap-2 px-3 py-2.5 text-sm">
                  <div className="min-w-0"><div className="font-medium">{i.label}</div>{i.detail && <div className="truncate text-xs text-ink-3">{i.detail}</div>}</div>
                  <span className="flex shrink-0 items-center gap-1"><Badge tone={tone(i.status)}>{i.status === 'OK' ? '✓' : i.status.toLowerCase()}</Badge>{i.generator && d.shipmentId && <a className="text-xs text-brand" href={i.code === 'LR' || i.code === 'POD' ? `/api/v1/trips/${d.trip.id}/documents/${i.code.toLowerCase()}` : `/api/v1/shipments/${d.shipmentId}/paperwork/generate/${i.code}?tripId=${d.trip.id}`} target="_blank" rel="noreferrer">PDF</a>}</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </Modal>
    </>
  );
}

// ---------------------------------------------------------------- fatigue guard (Motor Transport Workers Act limits)
// Honest arrival time, city no-entry window and the dock slot for the next stop.
function RoutePlanCard({ L, tripId, state }: { L: (k: Key) => string; tripId: string; state: string }) {
  const stop = ['IN_TRANSIT', 'UNLOADING_DOCK'].includes(state) ? 'DROP' : 'PICKUP';
  const plan = useQuery({ queryKey: ['trip-plan', tripId, 1], queryFn: () => api.get<Any>(`/api/v1/trips/${tripId}/plan`), refetchInterval: 10 * 60_000 });
  const slot = useQuery({ queryKey: ['dock-slots', tripId, stop], queryFn: () => api.get<Any>(`/api/v1/trips/${tripId}/dock-slots?stop=${stop}`), retry: false });
  const p = plan.data;
  const a = slot.data?.appointment;
  const entry = stop === 'PICKUP' ? p?.pickupEntry : p?.entry;
  if (!p && !a) return null;
  const hm = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
  return (
    <section className="space-y-2 rounded-2xl border border-line bg-white p-4 text-sm">
      {p && <div className="flex items-center justify-between gap-2"><span className="text-ink-3">{L('realEta')}</span><strong className={p.lateByMin ? 'text-critical' : ''}>{dateTime(p.arriveAt)}</strong></div>}
      {entry?.blocked && <div className="flex items-start gap-2 rounded-xl bg-amber-50 p-3 text-amber-900" role="status"><Octagon size={20} className="shrink-0" aria-hidden /><div><div className="font-semibold">{L('noEntry')}: {entry.city} {entry.window}</div><div>{L('entryFrom')} <strong>{entry.opensAt}</strong></div></div></div>}
      {a && a.status === 'BOOKED' && <div className="rounded-xl bg-sky-50 p-3 text-sky-900"><div className="flex justify-between gap-2"><span className="font-semibold">{L('dockSlot')}</span><strong>{dateTime(a.slot_start)}–{hm(a.slot_end)}</strong></div><div className="mt-1 text-xs">{slot.data?.dock?.name} · {L('dockLate')}</div></div>}
    </section>
  );
}

function ReeferCard({ L, tripId, range }: { L: (k: Key) => string; tripId: string; range: [number | null, number | null] }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [val, setVal] = useState('');
  const [busy, setBusy] = useState(false);
  const q = useQuery({ queryKey: ['cold-chain', tripId], queryFn: () => api.get<Any>(`/api/v1/trips/${tripId}/cold-chain`), refetchInterval: 60_000 });
  const [minC, maxC] = range;
  const last = q.data?.last as Any | null | undefined;
  const bad = last && ((maxC !== null && last.tempC > maxC) || (minC !== null && last.tempC < minC));
  const save = async () => {
    setBusy(true);
    try {
      await api.post(`/api/v1/trips/${tripId}/temperature`, { readings: [{ recordedAt: new Date().toISOString(), tempC: Number(val) }] });
      setVal('');
      toast.success('✓');
      void qc.invalidateQueries({ queryKey: ['cold-chain', tripId] });
    } catch (e) { toast.error(e); } finally { setBusy(false); }
  };
  return (
    <section className={cx('rounded-2xl border p-4', bad ? 'border-red-300 bg-red-50' : 'border-line bg-white')} role={bad ? 'alert' : undefined}>
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-2 text-base font-semibold"><Snowflake size={20} className="text-brand" aria-hidden />{L('reefer')}</span>
        <span className="text-xs text-ink-3">{L('reeferRange')} {minC ?? '—'}° – {maxC ?? '—'}°C</span>
      </div>
      <div className="mt-2 flex items-baseline gap-3">
        <span className={cx('tabular text-3xl font-bold', bad ? 'text-critical' : 'text-ink')}>{last ? `${last.tempC}°C` : '—'}</span>
        <span className={cx('text-sm font-medium', bad ? 'text-critical' : last ? 'text-good' : 'text-ink-3')}>{!last ? L('reeferNone') : bad ? L('reeferBad') : L('reeferOk')}</span>
      </div>
      {last && <div className="text-xs text-ink-3">{ago(last.at)}</div>}
      <div className="mt-3 flex gap-2">
        <Input className="h-12 flex-1 text-lg" inputMode="decimal" placeholder={L('reeferLog')} aria-label={L('reeferLog')} value={val} onChange={(e) => setVal(e.target.value.replace(/[^0-9.-]/g, ''))} />
        <Button size="lg" loading={busy} disabled={val.trim() === '' || Number.isNaN(Number(val)) || Number(val) < -40 || Number(val) > 70} onClick={() => void save()}>OK</Button>
      </div>
    </section>
  );
}

function FatigueBanner({ L }: { L: (k: Key) => string }) {
  const q = useQuery({ queryKey: ['driver-fatigue'], queryFn: () => api.get<Any>('/api/v1/driver/fatigue'), refetchInterval: 5 * 60_000 });
  const f = q.data;
  if (!f) return null;
  if (f.level === 'OK') {
    return f.stats ? <div className="flex items-center justify-between rounded-2xl bg-green-50 px-4 py-2 text-sm text-green-900"><span>{L('breakIn')}</span><strong>{Math.floor(f.breakDueInMin / 60)}h {f.breakDueInMin % 60}m</strong></div> : null;
  }
  const now = f.level === 'REST_NOW';
  return (
    <section className={cx('rounded-2xl p-4', now ? 'bg-critical text-white' : 'border border-amber-300 bg-amber-50 text-amber-900')} role={now ? 'alert' : 'status'}>
      <div className="flex items-start gap-3"><Moon size={26} className="shrink-0" aria-hidden /><div><div className="text-lg font-semibold leading-snug">{L(now ? 'restNow' : 'restSoon')}</div>{f.reasons[0] && <div className={cx('mt-1 text-sm', now ? 'text-red-100' : '')}>{f.reasons[0]}</div>}</div></div>
      {(f.restStops as Any[]).length > 0 && (
        <div className={cx('mt-3 rounded-xl p-3 text-sm', now ? 'bg-white/15' : 'bg-white')}>
          <div className="mb-1 font-semibold">{L('restStops')}</div>
          <ul className="space-y-1">{(f.restStops as Any[]).map((s) => <li key={s.id} className="flex justify-between gap-2"><span className="truncate">{s.verified ? '✓ ' : ''}{s.name}</span><a className="shrink-0 font-semibold underline" href={`https://www.google.com/maps/dir/?api=1&destination=${s.lat},${s.lon}`} target="_blank" rel="noreferrer">{s.km} km</a></li>)}</ul>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- stopped by police / RTO / GST squad
const CP_KINDS = ['POLICE', 'RTO', 'GST_MOBILE_SQUAD', 'STATE_BORDER', 'FOREST', 'WEIGHBRIDGE_CHECK', 'OTHER'] as const;
const CP_LABEL: Record<string, Record<Lang, string>> = {
  POLICE: { en: 'Police', hi: 'पुलिस', ta: 'போலீஸ்' },
  RTO: { en: 'RTO', hi: 'RTO', ta: 'RTO' },
  GST_MOBILE_SQUAD: { en: 'GST squad', hi: 'GST दस्ता', ta: 'GST குழு' },
  STATE_BORDER: { en: 'State border', hi: 'राज्य सीमा', ta: 'மாநில எல்லை' },
  FOREST: { en: 'Forest check', hi: 'वन चौकी', ta: 'வனச் சோதனை' },
  WEIGHBRIDGE_CHECK: { en: 'Weighbridge', hi: 'धर्म काँटा', ta: 'எடை மேடை' },
  OTHER: { en: 'Other', hi: 'अन्य', ta: 'மற்றவை' },
};
const CP_OUTCOMES: Array<[string, Record<Lang, string>]> = [
  ['CLEARED', { en: 'Let go, no fine', hi: 'छोड़ दिया, कोई जुर्माना नहीं', ta: 'விடுவித்தனர், அபராதம் இல்லை' }],
  ['FINE_WITH_RECEIPT', { en: 'Fine paid, got receipt', hi: 'जुर्माना भरा, रसीद मिली', ta: 'அபராதம் செலுத்தி ரசீது பெற்றேன்' }],
  ['GOODS_DETAINED', { en: 'Goods held', hi: 'माल रोका गया', ta: 'சரக்கு நிறுத்தப்பட்டது' }],
  ['VEHICLE_DETAINED', { en: 'Truck held', hi: 'ट्रक रोका गया', ta: 'லாரி நிறுத்தப்பட்டது' }],
  ['UNOFFICIAL_DEMAND', { en: 'Asked for money, no receipt', hi: 'बिना रसीद पैसे माँगे', ta: 'ரசீது இல்லாமல் பணம் கேட்டனர்' }],
];

function CheckpointButton({ L, lang }: { L: (k: Key) => string; lang: Lang }) {
  const qc = useQueryClient();
  const toast = useToast();
  const [pick, setPick] = useState(false);
  const [end, setEnd] = useState(false);
  const [guide, setGuide] = useState<string[] | null>(null);
  const [outcome, setOutcome] = useState('');
  const [amount, setAmount] = useState('');
  const [receipt, setReceipt] = useState('');
  const [mov, setMov] = useState('');
  const [busy, setBusy] = useState(false);
  const q = useQuery({ queryKey: ['driver-checkpoints'], queryFn: () => api.get<Any>('/api/v1/checkpoints') });
  const open = ((q.data?.stops ?? []) as Any[]).find((s) => !s.ended_at);
  const here = () => new Promise<{ lat?: number; lon?: number }>((res) => {
    if (!navigator.geolocation) return res({});
    navigator.geolocation.getCurrentPosition((p) => res({ lat: p.coords.latitude, lon: p.coords.longitude }), () => res({}), { timeout: 5000, maximumAge: 120_000 });
  });
  const start = async (kind: string) => {
    setBusy(true);
    try {
      const r = await api.post<Any>('/api/v1/checkpoints', { kind, ...(await here()) });
      setPick(false);
      if (r.guide) setGuide(r.guide);
      void qc.invalidateQueries({ queryKey: ['driver-checkpoints'] });
    } catch (e) { toast.error(e); } finally { setBusy(false); }
  };
  const finish = async () => {
    setBusy(true);
    try {
      await api.post(`/api/v1/checkpoints/${open!.id}/end`, { outcome, ...(amount ? { amountMinor: Math.round(Number(amount) * 100) } : {}), ...(receipt ? { receiptRef: receipt.trim() } : {}), ...(mov ? { movRefs: { 'MOV-02': mov.trim() } } : {}) });
      setEnd(false); setOutcome(''); setAmount(''); setReceipt(''); setMov('');
      toast.success(L('stopDone'));
      void qc.invalidateQueries({ queryKey: ['driver-checkpoints'] });
    } catch (e) { toast.error(e); } finally { setBusy(false); }
  };
  const needsReceipt = outcome === 'FINE_WITH_RECEIPT';
  return (
    <>
      {open ? (
        <button onClick={() => setEnd(true)} className="flex w-full items-center justify-between rounded-2xl bg-amber-500 px-4 py-3 text-left text-white">
          <span className="flex items-center gap-2 text-base font-semibold"><Siren size={20} aria-hidden />{L('stopOngoing')} · {CP_LABEL[open.kind]?.[lang] ?? titleCase(open.kind)}</span>
          <span className="text-sm font-semibold underline">{L('stopDone')}</span>
        </button>
      ) : (
        <button onClick={() => setPick(true)} className="flex w-full items-center justify-between rounded-2xl border border-line bg-white px-4 py-3 text-left">
          <span className="flex items-center gap-2 text-base font-semibold"><Siren size={20} className="text-amber-600" aria-hidden />{L('stopped')}</span>
          <span className="max-w-[50%] text-right text-xs text-ink-3">{L('stoppedHint')}</span>
        </button>
      )}
      <Modal open={pick} onClose={() => setPick(false)} title={L('whoStopped')}>
        <div className="grid grid-cols-2 gap-3">
          {CP_KINDS.map((k) => <button key={k} disabled={busy} onClick={() => void start(k)} className="h-16 rounded-2xl border border-line bg-white px-3 text-base font-semibold active:bg-slate-100 disabled:opacity-50">{CP_LABEL[k]![lang]}</button>)}
        </div>
      </Modal>
      <Modal open={!!guide} onClose={() => setGuide(null)} title="GST check">
        <ol className="list-decimal space-y-2 pl-5 text-base">{(guide ?? []).map((s) => <li key={s}>{s}</li>)}</ol>
      </Modal>
      <Modal open={end} onClose={() => setEnd(false)} title={L('howEnded')} footer={<Button size="lg" loading={busy} disabled={!outcome || (needsReceipt && (!receipt.trim() || !amount))} onClick={() => void finish()}>{L('save')}</Button>}>
        <div className="space-y-2">
          {CP_OUTCOMES.map(([k, label]) => <button key={k} onClick={() => setOutcome(k)} className={cx('w-full rounded-2xl border px-4 py-3 text-left text-base font-semibold', outcome === k ? 'border-brand bg-sky-50' : 'border-line bg-white')}>{label[lang]}</button>)}
          {(needsReceipt || outcome === 'UNOFFICIAL_DEMAND') && <Field label={L('amountPaid')}><Input className="h-12 text-lg" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value.replace(/\D/g, ''))} /></Field>}
          {needsReceipt && <Field label={L('receiptNo')}><Input className="h-12 text-lg" value={receipt} onChange={(e) => setReceipt(e.target.value)} /></Field>}
          {open?.kind === 'GST_MOBILE_SQUAD' && outcome === 'GOODS_DETAINED' && <Field label="MOV-02 number"><Input className="h-12 text-lg" value={mov} onChange={(e) => setMov(e.target.value)} /></Field>}
        </div>
      </Modal>
    </>
  );
}

// ---------------------------------------------------------------- SOS
const SOS_KINDS = ['ACCIDENT', 'MEDICAL', 'THEFT', 'BREAKDOWN', 'HARASSMENT', 'FIRE', 'OTHER'] as const;

function SosModal({ open, onClose, L, geo }: { open: boolean; onClose: () => void; L: (k: Key) => string; geo: Geo }) {
  const [sent, setSent] = useState<Any | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const send = async (kind: string) => {
    setBusy(true);
    setErr(null);
    try {
      setSent(await api.post('/api/v1/driver/sos', { kind, lat: geo.lat ?? undefined, lon: geo.lon ?? undefined }));
    } catch (e) {
      setErr(e instanceof ApiError && e.code === 'NETWORK' ? 'No signal. Call 112 now.' : errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  const close = () => { setSent(null); setErr(null); onClose(); };
  return (
    <Modal open={open} onClose={close} title={<span className="flex items-center gap-2 text-critical"><Siren size={20} /> {L('sos')}</span>}>
      {sent ? (
        <div className="space-y-3 text-center"><CheckCircle2 size={44} className="mx-auto text-good" /><p className="text-lg font-semibold">{L('sosSent')}</p></div>
      ) : (
        <>
          <p className="mb-3 text-base font-medium">{L('sosAsk')}</p>
          <div className="grid grid-cols-2 gap-3">
            {SOS_KINDS.map((k) => <button key={k} disabled={busy} onClick={() => void send(k)} className="h-16 rounded-2xl bg-red-50 text-base font-semibold text-red-900 ring-1 ring-red-200 active:bg-red-100 disabled:opacity-50">{titleCase(k)}</button>)}
          </div>
          {err && <p className="mt-3 text-sm font-medium text-critical" role="alert">{err}</p>}
        </>
      )}
      <a href="tel:112" className="mt-4 flex h-14 items-center justify-center gap-2 rounded-2xl bg-critical text-lg font-semibold text-white"><Phone size={20} /> Call 112</a>
    </Modal>
  );
}

// ---------------------------------------------------------------- help nearby (services + road reports)
const REPORT_KINDS = ['POLICE_CHECK', 'TRAFFIC', 'ACCIDENT', 'ROAD_CLOSURE', 'FLOOD', 'NO_ENTRY', 'UNSAFE_AREA', 'FUEL_SHORTAGE', 'GOOD_PARKING'];

function HelpTab({ L, home, geo, tripId }: { L: (k: Key) => string; home: Any | undefined; geo: Geo; tripId: string | null }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [sp, setSp] = useState<string | null>(null);
  const [report, setReport] = useState(false);
  const pos = geo.lat !== null ? { lat: geo.lat, lon: geo.lon } : null;
  const reports = useQuery({ queryKey: ['road-reports', pos ? Math.round(pos.lat! * 10) : 0], queryFn: () => api.get<Any[]>(`/api/v1/road-reports${pos ? `?lat=${pos.lat}&lon=${pos.lon}&radiusKm=80` : ''}`) });
  const vote = async (id: string, up: boolean) => {
    try {
      await api.post(`/api/v1/road-reports/${id}/vote`, { up });
      void qc.invalidateQueries({ queryKey: ['road-reports'] });
    } catch (e) {
      toast.error(e);
    }
  };
  const nearby: Any[] = home?.nearby ?? [];
  return (
    <div className="space-y-4">
      <section>
        <h2 className="mb-2 text-base font-semibold">{L('help')}</h2>
        {!nearby.length ? <Empty icon={<Utensils />} title="Nothing listed nearby yet" /> : (
          <ul className="space-y-2">
            {nearby.map((s) => (
              <li key={s.id}>
                <button onClick={() => setSp(s.id)} className="flex w-full items-center justify-between gap-3 rounded-2xl border border-line bg-white p-3 text-left">
                  <div className="min-w-0"><div className="truncate font-semibold">{s.name}</div><div className="text-xs text-ink-3">{titleCase(s.category)}{s.open_24x7 ? ' · 24×7' : ''}{s.rating_avg ? ` · ${Number(s.rating_avg).toFixed(1)}★` : ''}</div></div>
                  <div className="shrink-0 text-right"><div className="font-semibold">{s.km} km</div>{s.verified && <Badge tone="good">verified</Badge>}</div>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>
      <section>
        <div className="mb-2 flex items-center justify-between"><h2 className="text-base font-semibold">{L('roadReports')}</h2><Button size="sm" variant="secondary" onClick={() => setReport(true)} disabled={!pos}>{L('report')}</Button></div>
        <ul className="space-y-2">
          {(reports.data ?? []).slice(0, 20).map((r) => (
            <li key={r.id} className="flex items-center justify-between gap-2 rounded-2xl border border-line bg-white p-3 text-sm">
              <div className="min-w-0"><div className="font-medium">{titleCase(r.kind)}</div><div className="truncate text-xs text-ink-3">{r.note ?? ''} · {ago(r.created_at)}</div></div>
              <div className="flex shrink-0 items-center gap-1">
                <button className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs hover:bg-slate-100" onClick={() => void vote(r.id, true)} aria-label="Still there"><ThumbsUp size={14} />{r.upvotes}</button>
                <button className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs hover:bg-slate-100" onClick={() => void vote(r.id, false)} aria-label="Gone"><ThumbsDown size={14} /></button>
              </div>
            </li>
          ))}
          {!reports.isLoading && !(reports.data ?? []).length && <li className="text-sm text-ink-3">No reports near you.</li>}
        </ul>
      </section>
      <ServiceSheet id={sp} onClose={() => setSp(null)} geo={geo} tripId={tripId} L={L} />
      <ReportModal open={report} onClose={() => setReport(false)} geo={geo} L={L} />
    </div>
  );
}

function ServiceSheet({ id, onClose, geo, tripId, L }: { id: string | null; onClose: () => void; geo: Geo; tripId: string | null; L: (k: Key) => string }) {
  const toast = useToast();
  const q = useQuery({ queryKey: ['service', id], queryFn: () => api.get<Any>(`/api/v1/services/${id}`), enabled: !!id });
  const [cart, setCart] = useState<Record<string, number>>({});
  const [placed, setPlaced] = useState<Any | null>(null);
  const [busy, setBusy] = useState(false);
  const items: Any[] = q.data?.offerings ?? [];
  const total = items.reduce((s, o) => s + (cart[o.id] ?? 0) * Number(o.price_minor), 0);
  const place = async (paymentMethod: string) => {
    setBusy(true);
    try {
      const r = await api.post<Any>('/api/v1/orders', { servicePointId: id, lines: Object.entries(cart).filter(([, n]) => n > 0).map(([offeringId, qty]) => ({ offeringId, qty })), tripId: tripId ?? undefined, lat: geo.lat ?? undefined, lon: geo.lon ?? undefined, paymentMethod, scheduledFor: q.data?.category === 'PARKING' || q.data?.category === 'REST_STAY' ? new Date(Date.now() + 30 * 60_000).toISOString() : undefined });
      try { localStorage.setItem(`fm-order-code-${r.id}`, r.verificationCode); } catch { /* ignore */ }
      setPlaced(r);
      setCart({});
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  const close = () => { setPlaced(null); setCart({}); onClose(); };
  return (
    <Modal open={!!id} onClose={close} title={q.data?.name ?? '…'}>
      {q.isLoading ? <Loading /> : placed ? (
        <div className="text-center">
          <CheckCircle2 size={40} className="mx-auto text-good" />
          <p className="mt-2 font-semibold">{placed.ref} · {money(placed.totalMinor)}</p>
          <p className="mt-3 text-sm text-ink-2">Give this code only after you get the service:</p>
          <div className="my-3 font-mono text-4xl font-bold tracking-[0.4em]">{placed.verificationCode}</div>
        </div>
      ) : (
        <>
          {q.data?.lat && <a className="mb-3 inline-flex items-center gap-1 text-sm font-medium text-brand" href={`https://www.google.com/maps/dir/?api=1&destination=${q.data.lat},${q.data.lon}`} target="_blank" rel="noreferrer"><MapPin size={15} /> Directions</a>}
          <ul className="divide-y divide-line">
            {items.filter((o) => o.available).map((o) => (
              <li key={o.id} className="flex items-center justify-between gap-2 py-2.5">
                <div className="min-w-0"><div className="font-medium">{o.name}</div><div className="text-xs text-ink-3">{money(o.price_minor)} / {o.unit}</div></div>
                <div className="flex items-center gap-2">
                  <button className="grid h-10 w-10 place-items-center rounded-xl border border-line" aria-label="Fewer" onClick={() => setCart({ ...cart, [o.id]: Math.max(0, (cart[o.id] ?? 0) - 1) })}><Minus size={16} /></button>
                  <span className="w-5 text-center font-semibold tabular">{cart[o.id] ?? 0}</span>
                  <button className="grid h-10 w-10 place-items-center rounded-xl border border-line" aria-label="More" onClick={() => setCart({ ...cart, [o.id]: (cart[o.id] ?? 0) + 1 })}><Plus size={16} /></button>
                </div>
              </li>
            ))}
          </ul>
          {!items.length && <Empty title="No items listed" />}
          <div className="mt-4 grid grid-cols-2 gap-2">
            <Button size="lg" onClick={() => void place('FLEET_ACCOUNT')} disabled={!total} loading={busy}>{L('order')} · {money(total)}</Button>
            <Button size="lg" variant="secondary" onClick={() => void place('UPI')} disabled={!total || busy}>Pay UPI</Button>
          </div>
          <p className="mt-2 text-xs text-ink-3">Fleet account orders follow your fleet's daily limits.</p>
        </>
      )}
    </Modal>
  );
}

function ReportModal({ open, onClose, geo, L }: { open: boolean; onClose: () => void; geo: Geo; L: (k: Key) => string }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [note, setNote] = useState('');
  const send = async (kind: string) => {
    if (geo.lat === null || geo.lon === null) return;
    try {
      await api.post('/api/v1/road-reports', { kind, lat: geo.lat, lon: geo.lon, note: note || undefined });
      toast.success('Thanks — drivers behind you will see it');
      void qc.invalidateQueries({ queryKey: ['road-reports'] });
      setNote('');
      onClose();
    } catch (e) {
      toast.error(e);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title={L('report')}>
      <Field label="Note (optional)"><Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} /></Field>
      <div className="mt-3 grid grid-cols-2 gap-2">{REPORT_KINDS.map((k) => <button key={k} onClick={() => void send(k)} className="h-14 rounded-2xl border border-line bg-white text-sm font-semibold active:bg-slate-100">{titleCase(k)}</button>)}</div>
    </Modal>
  );
}

// ---------------------------------------------------------------- money (income & expense manager)
const EXPENSE_CATS = ['FOOD', 'FUEL', 'TOLL', 'PARKING', 'REPAIR', 'LOADING', 'CHALLAN', 'MEDICAL', 'OTHER'];

function MoneyTab({ L, tripId }: { L: (k: Key) => string; tripId: string | null }) {
  const q = useQuery({ queryKey: ['driver-wallet'], queryFn: () => api.get<Any>('/api/v1/driver/wallet') });
  const [add, setAdd] = useState(false);
  if (q.isLoading) return <Loading />;
  const s = q.data?.summary ?? {};
  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-3">
        <div className="rounded-2xl bg-green-50 p-4"><div className="text-xs text-green-900">{L('earnedMonth')}</div><div className="mt-1 text-2xl font-semibold tabular text-green-900">{money(s.earned_month)}</div></div>
        <div className="rounded-2xl bg-slate-100 p-4"><div className="text-xs text-ink-3">{L('spentMonth')}</div><div className="mt-1 text-2xl font-semibold tabular">{money(s.spent_month)}</div></div>
        <div className="rounded-2xl border border-line bg-white p-4"><div className="text-xs text-ink-3">Advances this month</div><div className="mt-1 text-lg font-semibold tabular">{money(s.advances_month)}</div></div>
        <div className="rounded-2xl border border-line bg-white p-4"><div className="text-xs text-ink-3">To be reimbursed</div><div className="mt-1 text-lg font-semibold tabular">{money(s.reimbursable)}</div></div>
      </div>
      <Button size="lg" className="w-full" icon={<Plus size={18} />} onClick={() => setAdd(true)}>{L('addExpense')}</Button>
      <section>
        <h2 className="mb-2 text-sm font-semibold">Expenses</h2>
        <ul className="space-y-2">{(q.data?.expenses ?? []).map((e: Any) => <li key={e.id} className="flex items-center justify-between rounded-2xl border border-line bg-white p-3 text-sm"><div><div className="font-medium">{titleCase(e.category)}</div><div className="text-xs text-ink-3">{dateTime(e.spent_at)}{e.note ? ` · ${e.note}` : ''}</div></div><div className="text-right"><div className="font-semibold tabular">{money(e.amount_minor)}</div><Badge tone={e.status === 'APPROVED' || e.status === 'REIMBURSED' ? 'good' : e.status === 'REJECTED' ? 'bad' : 'neutral'}>{e.status.toLowerCase()}</Badge></div></li>)}</ul>
      </section>
      <section>
        <h2 className="mb-2 text-sm font-semibold">Earnings</h2>
        <ul className="space-y-2">{(q.data?.earnings ?? []).map((e: Any) => <li key={e.id} className="flex items-center justify-between rounded-2xl border border-line bg-white p-3 text-sm"><div><div className="font-medium">{titleCase(e.kind)}</div><div className="text-xs text-ink-3">{dateTime(e.at)}{e.note ? ` · ${e.note}` : ''}</div></div><div className="font-semibold tabular text-green-800">+{money(e.amount_minor)}</div></li>)}</ul>
      </section>
      <ExpenseModal open={add} onClose={() => setAdd(false)} tripId={tripId} L={L} />
    </div>
  );
}

function ExpenseModal({ open, onClose, tripId, L }: { open: boolean; onClose: () => void; tripId: string | null; L: (k: Key) => string }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [f, setF] = useState({ category: 'FOOD', amount: '', note: '' });
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      const receipt = file ? await api.upload(file, { purpose: 'RECEIPT', docType: 'EXPENSE_RECEIPT' }, file.name) : null;
      await api.post('/api/v1/driver/expenses', { category: f.category, amountMinor: Math.round(Number(f.amount) * 100), note: f.note || undefined, tripId: tripId ?? undefined, receiptFileId: receipt?.id });
      toast.success('Expense saved');
      void qc.invalidateQueries({ queryKey: ['driver-wallet'] });
      setF({ category: 'FOOD', amount: '', note: '' });
      setFile(null);
      onClose();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title={L('addExpense')} footer={<Button size="lg" onClick={() => void save()} loading={busy} disabled={!(Number(f.amount) >= 1)}>{L('save')}</Button>}>
      <div className="space-y-3">
        <div className="grid grid-cols-3 gap-2">{EXPENSE_CATS.map((c) => <button key={c} onClick={() => setF({ ...f, category: c })} className={cx('h-12 rounded-xl border text-sm font-medium', f.category === c ? 'border-ink bg-ink text-white' : 'border-line bg-white')}>{titleCase(c)}</button>)}</div>
        <Field label="Amount (₹)"><Input className="h-14 text-2xl" inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value.replace(/[^\d.]/g, '') })} /></Field>
        <Field label="Note"><Input value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} maxLength={200} /></Field>
        <Field label="Receipt photo (optional)"><Input type="file" accept="image/*" capture="environment" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></Field>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- me (profile, language, family, jobs, privacy)
function MeTab({ L, lang, setLang, home }: { L: (k: Key) => string; lang: Lang; setLang: (l: Lang) => void; home: Any | undefined }) {
  const { logout } = useAuth();
  const toast = useToast();
  const qc = useQueryClient();
  const family = useQuery({ queryKey: ['driver-family'], queryFn: () => api.get<Any[]>('/api/v1/driver/family') });
  const jobs = useQuery({ queryKey: ['jobs'], queryFn: () => api.get<Any[]>('/api/v1/jobs') });
  const [addFam, setAddFam] = useState(false);
  const d = home?.driver ?? {};
  const removeFam = async (id: string) => {
    try {
      await api.del(`/api/v1/driver/family/${id}`);
      void qc.invalidateQueries({ queryKey: ['driver-family'] });
    } catch (e) {
      toast.error(e);
    }
  };
  const apply = async (id: string) => {
    try {
      await api.post(`/api/v1/jobs/${id}/apply`, {});
      toast.success('Applied — the fleet will contact you');
    } catch (e) {
      toast.error(e);
    }
  };
  const withdraw = async () => {
    try {
      await api.post('/api/v1/privacy/consents', { purpose: 'LOCATION_TRACKING', granted: false, noticeVersion: 'dpdp-v1', locale: lang, method: 'APP' });
      void qc.invalidateQueries({ queryKey: ['consents'] });
    } catch (e) {
      toast.error(e);
    }
  };
  return (
    <div className="space-y-4">
      <section className="rounded-2xl border border-line bg-white p-4">
        <div className="text-lg font-semibold">{d.name}</div>
        <div className="mt-1 flex flex-wrap gap-1.5 text-xs">
          {d.rating_count > 0 && <Badge>{Number(d.rating_avg).toFixed(1)}★ · {d.rating_count}</Badge>}
          {d.safety_score != null && <Badge tone="good">Safety {d.safety_score}</Badge>}
          <Badge tone={d.device_registered ? 'good' : 'warn'}>{d.device_registered ? 'Phone key registered' : 'Phone key pending'}</Badge>
        </div>
      </section>
      <MyScore L={L} />
      <section className="rounded-2xl border border-line bg-white p-4">
        <div className="mb-2 flex items-center gap-2 text-sm font-semibold"><Languages size={16} /> {L('language')}</div>
        <LangSwitch lang={lang} setLang={setLang} />
      </section>
      <section className="rounded-2xl border border-line bg-white p-4">
        <div className="mb-2 flex items-center justify-between"><span className="flex items-center gap-2 text-sm font-semibold"><Users size={16} /> {L('family')}</span><Button size="sm" variant="secondary" onClick={() => setAddFam(true)}>Add</Button></div>
        <p className="mb-2 text-xs text-ink-3">They get an SMS link to see your trip status (never your earnings) and are told if you raise an SOS.</p>
        <ul className="space-y-1.5 text-sm">{(family.data ?? []).filter((f) => f.active).map((f) => <li key={f.id} className="flex items-center justify-between"><span>{f.name}{f.relation ? ` (${f.relation})` : ''} · {f.phone_masked}</span><button onClick={() => void removeFam(f.id)} className="rounded p-1 text-ink-3 hover:bg-slate-100" aria-label={`Remove ${f.name}`}><Trash2 size={15} /></button></li>)}</ul>
      </section>
      <section className="rounded-2xl border border-line bg-white p-4">
        <div className="mb-2 flex items-center gap-2 text-sm font-semibold"><Briefcase size={16} /> {L('jobs')}</div>
        <ul className="space-y-2">{(jobs.data ?? []).slice(0, 10).map((j) => <li key={j.id} className="flex items-center justify-between gap-2 text-sm"><div className="min-w-0"><div className="truncate font-medium">{j.title}</div><div className="text-xs text-ink-3">{j.org_name}{j.salary_min_minor ? ` · ${money(j.salary_min_minor, { compact: true })}–${money(j.salary_max_minor, { compact: true })}/mo` : ''}</div></div><Button size="sm" variant="secondary" onClick={() => void apply(j.id)}>Apply</Button></li>)}</ul>
      </section>
      <section className="space-y-2">
        <Button variant="secondary" className="w-full" onClick={() => void withdraw()}>Stop location sharing (withdraw consent)</Button>
        <Button variant="ghost" className="w-full" icon={<LogOut size={16} />} onClick={() => void logout()}>{L('signOut')}</Button>
      </section>
      <FamilyModal open={addFam} onClose={() => setAddFam(false)} />
    </div>
  );
}

function FamilyModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [f, setF] = useState({ name: '', relation: 'Spouse', phone: '+91', shareLiveTrip: true, notifySos: true });
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setBusy(true);
    try {
      await api.post('/api/v1/driver/family', { ...f, phone: f.phone.replace(/[^\d+]/g, '') });
      toast.success('Added — they will get an SMS link');
      void qc.invalidateQueries({ queryKey: ['driver-family'] });
      setF({ name: '', relation: 'Spouse', phone: '+91', shareLiveTrip: true, notifySos: true });
      onClose();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="Add family member" footer={<Button size="lg" onClick={() => void save()} loading={busy} disabled={f.name.length < 2 || f.phone.replace(/\D/g, '').length < 10}>Add</Button>}>
      <div className="space-y-3">
        <Field label="Name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Relation"><Select value={f.relation} onChange={(e) => setF({ ...f, relation: e.target.value })}>{['Spouse', 'Parent', 'Child', 'Sibling', 'Friend'].map((r) => <option key={r}>{r}</option>)}</Select></Field>
        <Field label="Mobile number"><Input inputMode="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.shareLiveTrip} onChange={(e) => setF({ ...f, shareLiveTrip: e.target.checked })} /> Share trip status</label>
        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.notifySos} onChange={(e) => setF({ ...f, notifySos: e.target.checked })} /> Tell them if I raise an SOS</label>
      </div>
    </Modal>
  );
}
