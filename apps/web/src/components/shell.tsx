// Authenticated application shell: role-aware navigation, notifications, organisation switcher, command palette.

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity, BadgeCheck, BarChart3, Bell, Boxes, Building2, ClipboardCheck, Code2, FileText, Gavel, Gauge, Landmark, LayoutDashboard, LifeBuoy, LogOut, Map as MapIcon, Menu, Package, Plus, Radar, Receipt,
  Route, Search, Settings, ShieldAlert, Siren, Sparkles, Store, Truck, Users, Wallet, Warehouse, X, Cpu, ScrollText, Handshake, Anchor, FileCheck, Tag, ShieldCheck, Hourglass, IndianRupee, HeartPulse, CircleDot, CalendarClock, Wrench, FileSignature,
} from 'lucide-react';
import { useAuth, type Me } from '../lib/auth';
import { api } from '../lib/api';
import { ago } from '../lib/format';
import { Badge, cx } from './ui';

interface NavItem { to: string; label: string; icon: ReactNode; perm?: string }

function navFor(me: Me): Array<{ section: string; items: NavItem[] }> {
  return navForAll(me)
    .map((s) => ({ ...s, items: s.items.filter((it) => !it.perm || me.permissions.includes(it.perm)) }))
    .filter((s) => s.items.length > 0);
}

function navForAll(me: Me): Array<{ section: string; items: NavItem[] }> {
  const i = (I: typeof Gauge) => <I size={17} aria-hidden />;
  const common = (base: string): NavItem[] => [
    { to: `${base}/services`, label: 'Services', icon: i(Store) },
    { to: `${base}/support`, label: 'Support', icon: i(LifeBuoy) },
    { to: `${base}/settings`, label: 'Settings', icon: i(Settings) },
  ];
  switch (me.org.type) {
    case 'PLATFORM':
      return [
        { section: 'Operations', items: [{ to: '/app/ops', label: 'Control tower', icon: i(Radar), perm: 'ops:tower' }, { to: '/app/ops/compliance', label: 'Compliance desk', icon: i(ClipboardCheck), perm: 'ops:compliance' }, { to: '/app/ops/risk', label: 'Risk & assurance', icon: i(ShieldAlert), perm: 'ops:risk' }, { to: '/app/ops/disputes', label: 'Disputes & claims', icon: i(Gavel) }, { to: '/app/ops/paperwork', label: 'Paperwork', icon: i(FileCheck) }, { to: '/app/ops/exim', label: 'EXIM desk', icon: i(Anchor) }, { to: '/app/ops/detention', label: 'Detention', icon: i(Hourglass) }] },
        { section: 'Finance', items: [{ to: '/app/ops/finance', label: 'Reconciliation', icon: i(Landmark), perm: 'ops:finance' }] },
        { section: 'Network', items: [{ to: '/app/ops/orgs', label: 'Organisations', icon: i(Building2) }, { to: '/app/ops/intelligence', label: 'Intelligence & twin', icon: i(Cpu) }, { to: '/app/ops/continuity', label: 'Business continuity', icon: i(Activity) }, { to: '/app/ops/audit', label: 'Audit log', icon: i(ScrollText), perm: 'ops:admin' }, { to: '/app/ops/support', label: 'Support desk', icon: i(LifeBuoy), perm: 'ops:support' }] },
      ];
    case 'CARRIER':
    case 'BROKER':
      return [
        { section: 'Freight', items: [{ to: '/app/carrier', label: 'Overview', icon: i(LayoutDashboard) }, { to: '/app/carrier/loads', label: 'Load board', icon: i(Package), perm: 'tender:view' }, { to: '/app/carrier/dispatch', label: 'Dispatch', icon: i(Route), perm: 'trip:dispatch' }, { to: '/app/carrier/trips', label: 'Trips', icon: i(Truck) }, { to: '/app/carrier/backhaul', label: 'Backhaul', icon: i(Sparkles) }, { to: '/app/carrier/rfqs', label: 'Contract bids', icon: i(FileSignature), perm: 'tender:view' }, { to: '/app/carrier/paperwork', label: 'Paperwork', icon: i(FileCheck) }, { to: '/app/carrier/detention', label: 'Detention claims', icon: i(Hourglass) }] },
        { section: 'Fleet', items: [{ to: '/app/carrier/fleet', label: 'Fleet & drivers', icon: i(Boxes) }, { to: '/app/carrier/economics', label: 'Truck economics', icon: i(IndianRupee), perm: 'fleet:view' }, { to: '/app/carrier/safety', label: 'Driver safety', icon: i(HeartPulse), perm: 'fleet:view' }, { to: '/app/carrier/health', label: 'Fleet health', icon: i(Wrench), perm: 'fleet:view' }, { to: '/app/carrier/tyres', label: 'Tyres', icon: i(CircleDot), perm: 'fleet:view' }, { to: '/app/carrier/tolls', label: 'FASTag & tolls', icon: i(Tag), perm: 'fleet:view' }, { to: '/app/carrier/compliance', label: 'Compliance & papers', icon: i(ShieldCheck), perm: 'fleet:view' }, { to: '/app/carrier/finance', label: 'Payouts & invoices', icon: i(Wallet), perm: 'finance:view' }, { to: '/app/carrier/disputes', label: 'Disputes', icon: i(Gavel) }, { to: '/app/carrier/analytics', label: 'Analytics', icon: i(BarChart3), perm: 'analytics:view' }] },
        { section: 'More', items: common('/app/carrier') },
      ];
    case 'PARTNER':
      return [
        { section: 'Business', items: [{ to: '/app/partner', label: 'Overview', icon: i(LayoutDashboard) }, { to: '/app/partner/orders', label: 'Orders & bookings', icon: i(Receipt) }, { to: '/app/partner/listings', label: 'Listings', icon: i(Warehouse) }, { to: '/app/partner/exim', label: 'Customs jobs', icon: i(Anchor) }] },
        { section: 'More', items: [{ to: '/app/partner/support', label: 'Support', icon: i(LifeBuoy) }, { to: '/app/partner/settings', label: 'Settings', icon: i(Settings) }] },
      ];
    default:
      return [
        { section: 'Freight', items: [{ to: '/app/shipper', label: 'Overview', icon: i(LayoutDashboard) }, { to: '/app/shipper/new', label: 'Book a truck', icon: i(Plus), perm: 'shipment:create' }, { to: '/app/shipper/shipments', label: 'Shipments', icon: i(Package) }, { to: '/app/shipper/trips', label: 'Live trips', icon: i(MapIcon) }, { to: '/app/shipper/exim', label: 'EXIM & ports', icon: i(Anchor) }, { to: '/app/shipper/paperwork', label: 'Paperwork', icon: i(FileCheck) }, { to: '/app/shipper/docks', label: 'Dock calendar', icon: i(CalendarClock) }, { to: '/app/shipper/detention', label: 'Dock wait & detention', icon: i(Hourglass) }] },
        { section: 'Business', items: [{ to: '/app/shipper/finance', label: 'Invoices & payments', icon: i(Receipt), perm: 'finance:view' }, { to: '/app/shipper/disputes', label: 'Disputes & claims', icon: i(Gavel) }, { to: '/app/shipper/rfqs', label: 'Procurement (RFQs)', icon: i(FileSignature), perm: 'shipment:create' }, { to: '/app/shipper/contracts', label: 'Contracts', icon: i(Handshake) }, { to: '/app/shipper/analytics', label: 'Analytics & carbon', icon: i(BarChart3), perm: 'analytics:view' }] },
        { section: 'More', items: common('/app/shipper') },
      ];
  }
}

export function AppShell() {
  const { me, logout } = useAuth();
  const [open, setOpen] = useState(false);
  const [palette, setPalette] = useState(false);
  const loc = useLocation();
  useEffect(() => setOpen(false), [loc.pathname]);
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPalette((p) => !p);
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);
  if (!me) return null;
  const nav = navFor(me);
  return (
    <div className="flex h-full">
      <aside className={cx('fixed inset-y-0 left-0 z-40 flex w-64 flex-col bg-navy text-slate-300 transition-transform lg:static lg:translate-x-0', open ? 'translate-x-0' : '-translate-x-full')}>
        <div className="flex h-14 items-center gap-2 px-4">
          <img src="/icon.svg" alt="" className="h-7 w-7" />
          <span className="text-[15px] font-semibold text-white">FleetMatch <span className="text-sky-400">Ω</span></span>
          <button className="ml-auto rounded p-1 hover:bg-white/10 lg:hidden" onClick={() => setOpen(false)} aria-label="Close menu"><X size={18} /></button>
        </div>
        <OrgSwitcher me={me} />
        <nav className="scroll-thin flex-1 overflow-y-auto px-3 pb-4">
          {nav.map((s) => (
            <div key={s.section} className="mt-4">
              <div className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-500">{s.section}</div>
              {s.items.map((it) => (
                <NavLink key={it.to} to={it.to} end={it.to.split('/').length <= 3} className={({ isActive }) => cx('flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-sm transition-colors', isActive ? 'bg-white/10 font-medium text-white' : 'hover:bg-white/5 hover:text-white')}>
                  {it.icon}
                  {it.label}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <div className="border-t border-white/10 p-3">
          <a href="/docs" target="_blank" rel="noreferrer" className="flex items-center gap-2 rounded-lg px-2.5 py-2 text-sm hover:bg-white/5 hover:text-white"><Code2 size={17} aria-hidden /> API docs</a>
          <button onClick={() => void logout()} className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-sm hover:bg-white/5 hover:text-white"><LogOut size={17} aria-hidden /> Sign out</button>
        </div>
      </aside>
      {open && <div className="fixed inset-0 z-30 bg-black/40 lg:hidden" onClick={() => setOpen(false)} />}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="sticky top-0 z-20 flex h-14 items-center gap-3 border-b border-line bg-white/90 px-4 backdrop-blur sm:px-6">
          <button className="rounded p-1.5 hover:bg-slate-100 lg:hidden" onClick={() => setOpen(true)} aria-label="Open menu"><Menu size={20} /></button>
          <button onClick={() => setPalette(true)} className="flex h-9 w-full max-w-md items-center gap-2 rounded-lg border border-line bg-slate-50 px-3 text-sm text-ink-3 hover:bg-white">
            <Search size={16} aria-hidden /> Search trips, shipments, pages…
            <kbd className="ml-auto hidden rounded border border-line bg-white px-1.5 text-[11px] sm:inline">Ctrl K</kbd>
          </button>
          <div className="ml-auto flex items-center gap-2">
            <TrustChip me={me} />
            <Notifications />
            <div className="hidden text-right sm:block">
              <div className="text-sm font-medium leading-tight text-ink">{me.user.name}</div>
              <div className="text-xs leading-tight text-ink-3">{me.role.toLowerCase()} · {me.org.name}</div>
            </div>
          </div>
        </header>
        <main className="scroll-thin min-h-0 flex-1 overflow-y-auto">
          <div key={loc.pathname} className="fm-page">
            <Outlet />
          </div>
        </main>
      </div>
      {palette && <CommandPalette me={me} nav={nav.flatMap((s) => s.items)} onClose={() => setPalette(false)} />}
    </div>
  );
}

function TrustChip({ me }: { me: Me }) {
  if (me.isPlatform || !me.orgDetail) return null;
  const s = me.orgDetail.trust_score;
  return (
    <NavLink to={`${me.org.type === 'PARTNER' ? '/app/partner' : me.org.type === 'SHIPPER' || me.org.type === 'BROKER' ? '/app/shipper' : '/app/carrier'}/settings?tab=trust`} className="hidden items-center gap-1.5 rounded-full border border-line px-2.5 py-1 text-xs font-medium text-ink-2 hover:bg-slate-50 md:flex" title="TrustGraph score — click for the explainable breakdown">
      <BadgeCheck size={14} className={s >= 75 ? 'text-good' : s >= 55 ? 'text-amber-600' : 'text-critical'} aria-hidden /> Trust {s}
    </NavLink>
  );
}

function OrgSwitcher({ me }: { me: Me }) {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const sw = useMutation({ mutationFn: (orgId: string) => api.post('/api/v1/auth/switch-org', { orgId }), onSuccess: () => { qc.clear(); window.location.href = '/'; } });
  return (
    <div className="relative px-3">
      <button onClick={() => setOpen(!open)} disabled={me.memberships.length < 2} className="flex w-full items-center gap-2 rounded-lg bg-white/5 px-2.5 py-2 text-left hover:bg-white/10 disabled:cursor-default">
        <span className="grid h-7 w-7 shrink-0 place-items-center rounded-md bg-sky-500/20 text-xs font-bold text-sky-300">{me.org.name.slice(0, 2).toUpperCase()}</span>
        <span className="min-w-0">
          <span className="block truncate text-sm font-medium text-white">{me.org.name}</span>
          <span className="block text-[11px] text-slate-400">{me.org.type.toLowerCase()}</span>
        </span>
      </button>
      {open && me.memberships.length > 1 && (
        <div className="absolute inset-x-3 top-full z-10 mt-1 rounded-lg bg-white p-1 text-ink shadow-xl">
          {me.memberships.map((m) => (
            <button key={m.org_id} onClick={() => sw.mutate(m.org_id)} className="block w-full rounded-md px-3 py-2 text-left text-sm hover:bg-slate-100">{m.org_name} <span className="text-xs text-ink-3">· {m.org_type.toLowerCase()}</span></button>
          ))}
        </div>
      )}
    </div>
  );
}

function Notifications() {
  const [open, setOpen] = useState(false);
  const qc = useQueryClient();
  const nav = useNavigate();
  const q = useQuery({ queryKey: ['notifications'], queryFn: () => api.get<{ items: Array<{ id: string; title: string; body: string; link: string | null; severity: string; created_at: string; read_at: string | null }>; unread: number }>('/api/v1/notifications?limit=25'), refetchInterval: 20_000 });
  const markAll = useMutation({ mutationFn: () => api.post('/api/v1/notifications/read', { all: true }), onSuccess: () => qc.invalidateQueries({ queryKey: ['notifications'] }) });
  const unread = q.data?.unread ?? 0;
  return (
    <div className="relative">
      <button onClick={() => setOpen(!open)} className="relative rounded-lg p-2 text-ink-2 hover:bg-slate-100" aria-label={`Notifications${unread ? `, ${unread} unread` : ''}`}>
        <Bell size={19} />
        {unread > 0 && <span className="absolute right-1 top-1 grid h-4 min-w-4 place-items-center rounded-full bg-critical px-1 text-[10px] font-bold text-white">{unread > 9 ? '9+' : unread}</span>}
      </button>
      {open && (
        <>
          <div className="fixed inset-0 z-30" onClick={() => setOpen(false)} />
          <div className="absolute right-0 z-40 mt-2 w-[22rem] max-w-[90vw] overflow-hidden rounded-xl border border-line bg-white shadow-xl">
            <div className="flex items-center justify-between border-b border-line px-4 py-2.5">
              <span className="text-sm font-semibold">Notifications</span>
              <button onClick={() => markAll.mutate()} className="text-xs font-medium text-brand hover:underline">Mark all read</button>
            </div>
            <ul className="scroll-thin max-h-[60vh] overflow-y-auto">
              {(q.data?.items ?? []).map((n) => (
                <li key={n.id}>
                  <button onClick={() => { setOpen(false); if (n.link) nav(n.link.startsWith('/app') ? n.link : routeFor(n.link)); }} className={cx('block w-full border-b border-line/60 px-4 py-3 text-left hover:bg-slate-50', !n.read_at && 'bg-sky-50/50')}>
                    <div className="flex items-center gap-2">
                      {n.severity === 'CRITICAL' && <Siren size={14} className="text-critical" aria-hidden />}
                      <span className="text-sm font-medium text-ink">{n.title}</span>
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-xs text-ink-3">{n.body}</div>
                    <div className="mt-1 text-[11px] text-ink-3">{ago(n.created_at)}</div>
                  </button>
                </li>
              ))}
              {!q.data?.items.length && <li className="px-4 py-8 text-center text-sm text-ink-3">You're all caught up</li>}
            </ul>
          </div>
        </>
      )}
    </div>
  );
}

// Server links are portal-neutral (e.g. /trips/:id); map them into the current portal.
export function routeFor(link: string): string {
  const base = window.location.pathname.split('/').slice(0, 3).join('/');
  if (link.startsWith('/trips/')) return `${base}/trips/${link.split('/')[2]}`;
  if (link.startsWith('/shipments/')) return `${base}/shipments/${link.split('/')[2]}`;
  if (link.startsWith('/disputes/')) return `${base}/disputes/${link.split('/')[2]}`;
  if (link.startsWith('/ops/')) return `/app${link}`;
  if (link.startsWith('/fleet')) return `${base}/fleet`;
  if (link.startsWith('/finance')) return `${base}/finance`;
  if (link.startsWith('/partner/orders')) return `/app/partner/orders`;
  if (link.startsWith('/exim/')) return `${base}/exim/${link.split('/')[2]}`;
  if (link.startsWith('/tolls')) return `${base}/tolls`;
  if (link.startsWith('/compliance')) return `${base}/compliance`;
  if (link.startsWith('/detention')) return `${base}/detention`;
  if (link.startsWith('/safety')) return `${base}/safety`;
  if (link.startsWith('/health')) return `${base}/health`;
  if (link.startsWith('/rfqs/')) return `${base}/rfqs/${link.split('/')[2]}`;
  return base;
}

function CommandPalette({ me, nav, onClose }: { me: Me; nav: NavItem[]; onClose: () => void }) {
  const [q, setQ] = useState('');
  const navigate = useNavigate();
  const base = nav[0]?.to.split('/').slice(0, 3).join('/') ?? '/app';
  const trips = useQuery({ queryKey: ['palette-trips', q], queryFn: () => api.get<Array<{ id: string; ref: string; origin_name: string; dest_name: string; state: string }>>(`/api/v1/trips?limit=6&q=${encodeURIComponent(q)}`), enabled: q.length >= 2 && (me.permissions.includes('trip:view') || me.isPlatform) });
  const pages = useMemo(() => nav.filter((n) => n.label.toLowerCase().includes(q.toLowerCase())), [nav, q]);
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-slate-900/40 p-4 pt-[12vh]" onMouseDown={onClose}>
      <div className="w-full max-w-xl overflow-hidden rounded-2xl bg-white shadow-2xl" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2 border-b border-line px-4">
          <Search size={18} className="text-ink-3" aria-hidden />
          <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && onClose()} placeholder="Type a trip ref, city or page…" className="h-12 flex-1 bg-transparent text-sm outline-none" />
        </div>
        <ul className="max-h-[50vh] overflow-y-auto p-2">
          {pages.map((p) => (
            <li key={p.to}><button onClick={() => { navigate(p.to); onClose(); }} className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm hover:bg-slate-100">{p.icon}{p.label}</button></li>
          ))}
          {(trips.data ?? []).map((t) => (
            <li key={t.id}><button onClick={() => { navigate(`${base}/trips/${t.id}`); onClose(); }} className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm hover:bg-slate-100"><Truck size={16} aria-hidden /> <span className="font-medium">{t.ref}</span> <span className="truncate text-ink-3">{t.origin_name} → {t.dest_name}</span><Badge className="ml-auto">{t.state.toLowerCase().replace(/_/g, ' ')}</Badge></button></li>
          ))}
          {!pages.length && !(trips.data ?? []).length && <li className="px-3 py-6 text-center text-sm text-ink-3"><FileText className="mx-auto mb-2" size={18} />No matches</li>}
        </ul>
      </div>
    </div>
  );
}

export function UsersIcon() {
  return <Users size={16} />;
}
