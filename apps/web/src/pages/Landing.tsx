import { Link } from 'react-router';
import { ArrowRight, BadgeCheck, Boxes, Cpu, Gavel, Landmark, Leaf, Lock, Map as MapIcon, Package, Radar, Route, Scale, ShieldCheck, Smartphone, Store, Truck, Users, Warehouse, WifiOff } from 'lucide-react';

const pillars = [
  { icon: Package, title: 'Freight marketplace', body: 'Instant quotes benchmarked against the live market index, contract cascades, reverse auctions and exclusive award with zero double-booking.' },
  { icon: Radar, title: 'Control tower', body: 'Live trips, dwell and deviation detection, delay prediction, SOS, abort-and-rescue and mid-trip driver handoff.' },
  { icon: ShieldCheck, title: 'Compliance by design', body: 'VAHAN/SARATHI checks, e-way bill Part-A/B with Red Legal Hold, GST 5%/18% and Income-tax Act 2025 TDS engine.' },
  { icon: Lock, title: 'Tamper-evident proof', body: 'Signed, hash-chained driver evidence, E0–E5 grading, zero-login consignee PIN sign-off and offline delivery codes.' },
  { icon: Landmark, title: 'Escrow settlement', body: 'Double-entry ledger enforced in PostgreSQL, tri-track RBI custody, 3-way audit, 48 h bank-change lock, hourly reconciliation.' },
  { icon: Store, title: 'Service networks', body: 'Food, parking, mechanics, fuel, EV, weighbridges, warehouses, labour, containers, insurance — one search, one booking flow.' },
  { icon: Smartphone, title: 'Driver super-app', body: 'Offline-first, three-tap trip flow in English, हिन्दी and தமிழ், SOS, family connect, income & expense manager.' },
  { icon: Cpu, title: 'Intelligence & twin', body: 'Rate index, demand forecasts, backhaul matching, ISO 14083 carbon, SLA analytics and a reproducible network digital twin.' },
];

const divisions = ['Freight Network', 'Fleet Network', 'NetworkFlow Ω', 'Control Tower', 'RecoveryGrid', 'Warehouse Network', 'Container & Equipment', 'Food Network', 'Roadside Network', 'Fuel & Energy', 'Parking & Rest', 'DriverCare', 'Commerce Network', 'Labour Network', 'Financial Network', 'Cargo Protection', 'Trade & Compliance', 'Reverse Logistics', 'TrustGraph Ω', 'Intelligence Network'];

export default function Landing() {
  return (
    <div className="min-h-full bg-white">
      <header className="mx-auto flex max-w-7xl items-center gap-3 px-6 py-5">
        <img src="/icon.svg" alt="" className="h-8 w-8" />
        <span className="text-lg font-semibold">FleetMatch <span className="text-sky-600">Ω</span></span>
        <nav className="ml-auto flex items-center gap-2">
          <Link to="/driver" className="hidden rounded-lg px-3 py-2 text-sm font-medium text-ink-2 hover:bg-slate-100 sm:block">Driver app</Link>
          <Link to="/login" className="rounded-lg px-3 py-2 text-sm font-medium text-ink-2 hover:bg-slate-100">Sign in</Link>
          <Link to="/signup" className="rounded-lg bg-ink px-4 py-2 text-sm font-medium text-white hover:bg-slate-800">Get started</Link>
        </nav>
      </header>

      <section className="relative overflow-hidden bg-navy text-white">
        <div className="absolute inset-0 opacity-30" style={{ background: 'radial-gradient(60rem 30rem at 80% -10%, #0ea5e9 0%, transparent 60%), radial-gradient(40rem 20rem at 10% 120%, #1baf7a 0%, transparent 60%)' }} />
        <div className="relative mx-auto grid max-w-7xl gap-10 px-6 py-16 lg:grid-cols-2 lg:py-24">
          <div>
            <span className="inline-flex items-center gap-2 rounded-full bg-white/10 px-3 py-1 text-xs font-medium text-sky-200"><BadgeCheck size={14} /> Built for Indian road freight · RBI PA · GST · DPDP-ready</span>
            <h1 className="mt-5 text-4xl font-semibold leading-tight tracking-tight sm:text-5xl">The operating system for every truck, trip and the people who move India.</h1>
            <p className="mt-5 max-w-xl text-lg text-slate-300">One platform connects shippers, fleets, drivers and the services they depend on — with proof that can't be faked, money that can't go missing and safety that is never traded for speed.</p>
            <div className="mt-8 flex flex-wrap gap-3">
              <Link to="/signup" className="inline-flex items-center gap-2 rounded-xl bg-sky-500 px-5 py-3 font-semibold text-white hover:bg-sky-400">Create an account <ArrowRight size={18} /></Link>
              <Link to="/login" className="inline-flex items-center gap-2 rounded-xl bg-white/10 px-5 py-3 font-semibold text-white hover:bg-white/15">Explore the live demo</Link>
            </div>
          </div>
          <div className="grid grid-cols-2 gap-3 self-center">
            {[
              { k: '0', v: 'double-booked trucks', i: Truck },
              { k: '₹0', v: 'reconciliation drift', i: Scale },
              { k: '3 taps', v: 'to confirm a delivery', i: Smartphone },
              { k: '100%', v: 'offline-safe evidence', i: WifiOff },
            ].map(({ k, v, i: I }) => (
              <div key={v} className="rounded-2xl bg-white/5 p-5 ring-1 ring-white/10">
                <I className="text-sky-300" size={22} />
                <div className="mt-3 text-3xl font-semibold">{k}</div>
                <div className="text-sm text-slate-400">{v}</div>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="mx-auto max-w-7xl px-6 py-16">
        <h2 className="text-2xl font-semibold tracking-tight">Everything a logistics business runs on</h2>
        <p className="mt-2 max-w-2xl text-ink-3">FleetMatch coordinates existing trucks, warehouses, garages, pumps and insurers — it verifies them, books them and settles them. It never needs to own them.</p>
        <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          {pillars.map(({ icon: I, title, body }) => (
            <div key={title} className="rounded-2xl border border-line p-5">
              <span className="grid h-10 w-10 place-items-center rounded-xl bg-brand-soft text-brand"><I size={20} /></span>
              <h3 className="mt-4 font-semibold">{title}</h3>
              <p className="mt-1.5 text-sm text-ink-3">{body}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="border-y border-line bg-canvas">
        <div className="mx-auto max-w-7xl px-6 py-14">
          <h2 className="text-xl font-semibold tracking-tight">20 business divisions, one data model</h2>
          <div className="mt-6 flex flex-wrap gap-2">
            {divisions.map((d, i) => (
              <span key={d} className="rounded-full border border-line bg-white px-3 py-1.5 text-sm text-ink-2"><span className="mr-1.5 text-ink-3">{i + 1}</span>{d}</span>
            ))}
          </div>
          <div className="mt-10 grid gap-6 md:grid-cols-3">
            {[
              { i: Users, t: 'For shippers', b: 'Book in seconds, track live, share zero-login links with consignees, pay into escrow and get GST-correct invoices.' },
              { i: Route, t: 'For fleets & brokers', b: 'Net-payout load board, backhaul matching, dispatcher workbench, advances, T+1 payouts and TDS certificates.' },
              { i: Warehouse, t: 'For service partners', b: 'List once, get verified, receive orders from fleets on credit with spend controls — paid through the platform ledger.' },
            ].map(({ i: I, t, b }) => (
              <div key={t}>
                <I className="text-brand" size={22} />
                <h3 className="mt-3 font-semibold">{t}</h3>
                <p className="mt-1 text-sm text-ink-3">{b}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      <section className="mx-auto grid max-w-7xl gap-6 px-6 py-14 md:grid-cols-3">
        {[
          { i: Gavel, t: 'Explainable trust', b: 'Every trust score is a transparent sum of named components with an appeal path — never an opaque AI deciding a livelihood.' },
          { i: Leaf, t: 'Carbon you can defend', b: 'ISO 14083 / GLEC well-to-wheel accounting per trip, with backhaul savings measured, not guessed.' },
          { i: MapIcon, t: 'Safety over speed', b: 'Hours-of-service checks before dispatch, penalty-free halts for police, no-entry and weather, and SOS that reaches family.' },
        ].map(({ i: I, t, b }) => (
          <div key={t} className="rounded-2xl bg-navy p-6 text-white">
            <I className="text-sky-300" size={22} />
            <h3 className="mt-3 font-semibold">{t}</h3>
            <p className="mt-1 text-sm text-slate-300">{b}</p>
          </div>
        ))}
      </section>

      <footer className="border-t border-line">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center gap-4 px-6 py-6 text-sm text-ink-3">
          <Boxes size={16} /> FleetMatch Ω · <a className="hover:text-ink" href="/docs">API & developer docs</a>
          <span className="ml-auto">Made in India for Indian roads</span>
        </div>
      </footer>
    </div>
  );
}
