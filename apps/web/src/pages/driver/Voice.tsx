// Hands-free voice assistant for drivers: tap the mic, say "khana", "diesel", "kitna door", "SOS"… in English,
// Hindi or Tamil, and the app answers aloud in the driver's language. Uses the browser's own speech recognition
// and synthesis (Chrome on Android supports en-IN, hi-IN and ta-IN). It never takes an irreversible action on its
// own: SOS only opens the SOS sheet, "reached" only explains which button to press.

import { useEffect, useRef, useState } from 'react';
import { Mic, MicOff } from 'lucide-react';
import { parseVoiceIntent, SPEECH_LANG, type VoiceIntent } from '@fleetmatch/shared';
import { api } from '../../lib/api';
import { cx } from '../../components/ui';
import { t, tf, type Key, type Lang } from './i18n';

type Any = Record<string, any>;
export type VoiceTab = 'trip' | 'food' | 'help' | 'money' | 'me';
export interface VoiceResult { say: string; tab?: VoiceTab; sos?: boolean }

type Recognition = { lang: string; interimResults: boolean; maxAlternatives: number; start(): void; abort(): void; onresult: ((e: Any) => void) | null; onerror: ((e: Any) => void) | null; onend: (() => void) | null };
const RecognitionCtor = (): (new () => Recognition) | null => {
  const w = window as unknown as Any;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
};
export const voiceSupported = () => typeof window !== 'undefined' && RecognitionCtor() !== null;

const hm = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata', hour: '2-digit', minute: '2-digit', hour12: false });
const ist = (d: Date) => d.toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata' });
const when = (iso: string) => (ist(new Date(iso)) === ist(new Date()) ? hm(iso) : `${new Date(iso).toLocaleDateString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short' })}, ${hm(iso)}`);
const rupees = (minor: unknown) => `₹${Math.round(Number(minor ?? 0) / 100).toLocaleString('en-IN')}`;

export function speak(text: string, lang: Lang) {
  try {
    const s = window.speechSynthesis;
    if (!s) return;
    s.cancel();
    const u = new SpeechSynthesisUtterance(text);
    u.lang = SPEECH_LANG[lang] ?? 'en-IN';
    const v = s.getVoices().find((x) => x.lang === u.lang) ?? s.getVoices().find((x) => x.lang.startsWith(lang));
    if (v) u.voice = v;
    u.rate = 0.95;
    s.speak(u);
  } catch { /* speech is a nicety; the on-screen text still shows */ }
}

/** Turns an intent into a spoken answer, fetching what it needs. Exported for tests and the typed fallback. */
export async function answerVoice(intent: VoiceIntent | null, lang: Lang, ctx: { tripId: string | null; lat: number | null; lon: number | null }): Promise<VoiceResult> {
  const L = (k: Key) => t(lang, k);
  switch (intent) {
    case 'SOS': return { say: L('vSos'), sos: true };
    case 'FOOD': {
      const q = ctx.lat !== null ? `?lat=${ctx.lat}&lon=${ctx.lon}` : '';
      const m = await api.get<Any>(`/api/v1/driver/meal-plan${q}`).catch(() => null);
      const stop = (m?.stops as Any[] | undefined)?.find((s) => s.kind !== 'ARRIVAL' && s.outlets?.length);
      const o = stop?.outlets?.[0];
      if (!stop || !o) return { say: L('vNoMeal'), tab: 'food' };
      const meal = (['BREAKFAST', 'LUNCH', 'DINNER', 'TEA'].includes(stop.meal) ? L(stop.meal as Key) : L('TEA'));
      return { say: tf(lang, 'vMeal', { meal, name: o.name, km: Math.round(Number(stop.km ?? 0)), time: hm(stop.at) }), tab: 'food' };
    }
    case 'ETA': {
      if (!ctx.tripId) return { say: L('vNoTrip') };
      const p = await api.get<Any>(`/api/v1/trips/${ctx.tripId}/plan`).catch(() => null);
      if (!p) return { say: L('vNoTrip') };
      return { say: tf(lang, 'vEta', { time: when(p.arriveAt), km: Math.round(Number(p.remainingKm ?? 0)) }), tab: 'trip' };
    }
    case 'BREAK': {
      const f = await api.get<Any>('/api/v1/driver/fatigue').catch(() => null);
      if (f?.level === 'REST_NOW') return { say: L('vRestNow'), tab: 'trip' };
      const m = Math.max(0, Number(f?.breakDueInMin ?? 0));
      return { say: tf(lang, 'vBreak', { h: Math.floor(m / 60), m: m % 60 }), tab: 'trip' };
    }
    case 'MONEY': {
      const w = await api.get<Any>('/api/v1/driver/wallet').catch(() => null);
      return { say: tf(lang, 'vMoney', { earned: rupees(w?.summary?.earned_month), spent: rupees(w?.summary?.spent_month) }), tab: 'money' };
    }
    case 'FUEL':
    case 'HELP': return { say: L('vFuel'), tab: 'help' };
    case 'PAPERS': return { say: L('vPapers'), tab: 'trip' };
    case 'REACHED': return { say: L('vReached'), tab: 'trip' };
    case 'CHECK': return { say: L('vCheck'), tab: 'trip' };
    case 'TRIP': return { say: L('vTrip'), tab: 'trip' };
    default: return { say: L('voiceNotHeard') };
  }
}

/** Mic button for the driver app header. Hidden when the browser has no speech recognition. */
export function VoiceButton({ lang, ctx, onResult }: { lang: Lang; ctx: { tripId: string | null; lat: number | null; lon: number | null }; onResult: (r: VoiceResult) => void }) {
  const [state, setState] = useState<'idle' | 'listening' | 'thinking'>('idle');
  const [caption, setCaption] = useState<string | null>(null);
  const rec = useRef<Recognition | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => { rec.current?.abort(); window.clearTimeout(timer.current); }, []);
  if (!voiceSupported()) return null;

  const show = (text: string) => {
    setCaption(text);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setCaption(null), 7000);
  };
  const start = () => {
    if (state === 'listening') { rec.current?.abort(); setState('idle'); return; }
    const Ctor = RecognitionCtor();
    if (!Ctor) return show(t(lang, 'voiceUnsupported'));
    const r = new Ctor();
    r.lang = SPEECH_LANG[lang] ?? 'en-IN';
    r.interimResults = false;
    r.maxAlternatives = 3;
    let heard = false;
    r.onresult = async (e: Any) => {
      heard = true;
      const alts: string[] = Array.from((e.results?.[0] ?? []) as ArrayLike<Any>).map((a) => String(a.transcript ?? ''));
      const intent = alts.map((a) => parseVoiceIntent(a)).find((x) => x) ?? null;
      setState('thinking');
      const res = await answerVoice(intent, lang, ctx);
      setState('idle');
      show(`“${alts[0] ?? ''}” — ${res.say}`);
      speak(res.say, lang);
      onResult(res);
    };
    r.onerror = (e: Any) => { if (e?.error !== 'aborted') { show(t(lang, e?.error === 'not-allowed' ? 'voiceUnsupported' : 'voiceNotHeard')); } setState('idle'); };
    r.onend = () => { if (!heard) setState((s) => (s === 'listening' ? 'idle' : s)); };
    rec.current = r;
    try { r.start(); setState('listening'); show(t(lang, 'voiceListen')); } catch { setState('idle'); }
  };

  return (
    <>
      <button onClick={start} className={cx('grid h-10 w-10 shrink-0 place-items-center rounded-full transition-colors active:scale-95', state === 'listening' ? 'animate-pulse bg-critical text-white' : state === 'thinking' ? 'bg-sky-500/30 text-sky-100' : 'bg-white/10 text-white')} aria-label={t(lang, 'voice')} aria-pressed={state === 'listening'}>
        {state === 'listening' ? <MicOff size={20} aria-hidden /> : <Mic size={20} aria-hidden />}
      </button>
      {caption && (
        <div className="fixed inset-x-0 top-16 z-40 mx-auto max-w-md px-4" role="status" aria-live="polite">
          <button onClick={() => setCaption(null)} className="w-full rounded-2xl bg-ink px-4 py-3 text-left text-base leading-snug text-white shadow-xl">{caption}</button>
        </div>
      )}
    </>
  );
}
