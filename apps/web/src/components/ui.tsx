// FleetMatch UI kit: small, accessible primitives styled with Tailwind tokens.

import { createContext, useCallback, useContext, useEffect, useState, type ButtonHTMLAttributes, type InputHTMLAttributes, type ReactNode, type SelectHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import { AlertTriangle, CheckCircle2, Info, Loader2, ShieldAlert, X, XCircle } from 'lucide-react';
import { createPortal, flushSync } from 'react-dom';
import { errorMessage } from '../lib/api';
import { money, stateLabel } from '../lib/format';

export const cx = (...c: Array<string | false | null | undefined>) => c.filter(Boolean).join(' ');

// ---------------------------------------------------------------- layout
export function Page({ title, subtitle, actions, children, back }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; children: ReactNode; back?: ReactNode }) {
  return (
    <div className="mx-auto w-full max-w-[1440px] px-4 py-5 sm:px-6 lg:px-8">
      {back}
      <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="truncate text-xl font-semibold tracking-tight text-ink sm:text-2xl">{title}</h1>
          {subtitle && <div className="mt-1 text-sm text-ink-3">{subtitle}</div>}
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {children}
    </div>
  );
}

export function Card({ title, action, children, className, padded = true, subtitle }: { title?: ReactNode; action?: ReactNode; children: ReactNode; className?: string; padded?: boolean; subtitle?: ReactNode }) {
  return (
    <section className={cx('fm-rise rounded-xl border border-line bg-panel shadow-[0_1px_2px_rgba(15,23,42,0.04)]', className)}>
      {(title || action) && (
        <header className="flex items-start justify-between gap-3 border-b border-line px-4 py-3">
          <div className="min-w-0">
            {title && <h2 className="text-sm font-semibold text-ink">{title}</h2>}
            {subtitle && <p className="mt-0.5 text-xs text-ink-3">{subtitle}</p>}
          </div>
          {action}
        </header>
      )}
      <div className={padded ? 'p-4' : ''}>{children}</div>
    </section>
  );
}

export function Grid({ children, cols = 4, className }: { children: ReactNode; cols?: 2 | 3 | 4 | 5 | 6; className?: string }) {
  const map = { 2: 'sm:grid-cols-2', 3: 'sm:grid-cols-2 lg:grid-cols-3', 4: 'sm:grid-cols-2 lg:grid-cols-4', 5: 'sm:grid-cols-2 lg:grid-cols-5', 6: 'sm:grid-cols-3 lg:grid-cols-6' };
  return <div className={cx('grid grid-cols-1 gap-4', map[cols], className)}>{children}</div>;
}

// ---------------------------------------------------------------- data display
export function Stat({ label, value, hint, icon, tone = 'neutral' }: { label: string; value: ReactNode; hint?: ReactNode; icon?: ReactNode; tone?: 'neutral' | 'good' | 'warn' | 'bad' | 'brand' }) {
  const ring = { neutral: 'text-ink-3 bg-slate-100', good: 'text-good-ink bg-green-50', warn: 'text-warn-ink bg-amber-50', bad: 'text-critical bg-red-50', brand: 'text-brand bg-brand-soft' }[tone];
  return (
    <div className="rounded-xl border border-line bg-panel p-4">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium uppercase tracking-wide text-ink-3">{label}</span>
        {icon && <span className={cx('grid h-8 w-8 place-items-center rounded-lg', ring)}>{icon}</span>}
      </div>
      <div className="mt-2 text-2xl font-semibold tracking-tight text-ink tabular">{value}</div>
      {hint && <div className="mt-1 text-xs text-ink-3">{hint}</div>}
    </div>
  );
}

type Tone = 'neutral' | 'info' | 'good' | 'warn' | 'serious' | 'bad' | 'brand' | 'dark';
export function Badge({ children, tone = 'neutral', icon, className }: { children: ReactNode; tone?: Tone; icon?: ReactNode; className?: string }) {
  const t = {
    neutral: 'bg-slate-100 text-slate-700 ring-slate-200',
    info: 'bg-sky-50 text-sky-800 ring-sky-200',
    good: 'bg-green-50 text-good-ink ring-green-200',
    warn: 'bg-amber-50 text-warn-ink ring-amber-200',
    serious: 'bg-orange-50 text-orange-800 ring-orange-200',
    bad: 'bg-red-50 text-red-800 ring-red-200',
    brand: 'bg-brand-soft text-brand ring-sky-200',
    dark: 'bg-slate-800 text-white ring-slate-700',
  }[tone];
  return <span className={cx('inline-flex items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset', t, className)}>{icon}{children}</span>;
}

const STATE_TONE: Record<string, Tone> = {
  AWARDED_PENDING_COMPLIANCE: 'info', COMPLIANCE_HOLD: 'bad', DISPATCH_CLEARED: 'brand', EN_ROUTE_PICKUP: 'brand', AT_PICKUP_LOADING: 'brand', IN_TRANSIT: 'info',
  UNLOADING_DOCK: 'warn', DELIVERED_CLEAN: 'good', DELIVERED_EXCEPTION: 'serious', AUDITED_3WAY: 'good', DISPUTED_HOLD: 'bad', SETTLED: 'good', CANCELLED: 'neutral', CANCELLED_ABORTED: 'serious',
  TENDERING: 'info', ASSIGNED: 'brand', DELIVERED: 'good', COMPLETED: 'good', EXPIRED: 'neutral', DRAFT: 'neutral', OPEN: 'info', AWARDED: 'good',
  PAID: 'good', ON_HOLD: 'warn', PENDING: 'neutral', BATCHED: 'info', ISSUED: 'info', RESOLVED: 'good', REJECTED: 'neutral', UNDER_REVIEW: 'warn', ACTIVE: 'good', COOLDOWN: 'warn',
  CLEARED_E3: 'good', PROVISIONAL_E2: 'warn', BLOCKED: 'bad', E2_OVERDUE_HOLD: 'bad', PART_A_STAGED: 'warn', NOT_REQUIRED: 'neutral', FAILED: 'bad', HEALTHY: 'good', DRIFT: 'bad',
  ACCEPTED: 'good', QUARANTINED_E1: 'bad', REJECTED_SUPERSEDED: 'neutral', PLACED: 'info', REQUESTED: 'info', CONFIRMED: 'brand', PREPARING: 'brand', DISPATCHED: 'brand', CHECKED_IN: 'brand', ASSIGNED_DISPATCH: 'brand', ON_SITE: 'brand',
};

export function StatePill({ state, label }: { state: string; label?: string }) {
  const tone = STATE_TONE[state] ?? 'neutral';
  const icon = tone === 'good' ? <CheckCircle2 size={12} aria-hidden /> : tone === 'bad' ? <ShieldAlert size={12} aria-hidden /> : tone === 'warn' || tone === 'serious' ? <AlertTriangle size={12} aria-hidden /> : null;
  return <Badge tone={tone} icon={icon}>{label ?? stateLabel(state)}</Badge>;
}

export function Severity({ level }: { level: string }) {
  const tone = level === 'CRITICAL' ? 'bad' : level === 'HIGH' ? 'serious' : level === 'MEDIUM' ? 'warn' : 'neutral';
  const icon = level === 'CRITICAL' || level === 'HIGH' ? <ShieldAlert size={12} aria-hidden /> : <AlertTriangle size={12} aria-hidden />;
  return <Badge tone={tone} icon={icon}>{level.toLowerCase()}</Badge>;
}

export function Grade({ grade }: { grade: string | null | undefined }) {
  const g = grade ?? 'E0';
  const tone: Tone = g === 'E5' || g === 'E4' ? 'good' : g === 'E3' ? 'brand' : g === 'E2' ? 'warn' : g === 'E1' ? 'bad' : 'neutral';
  const label: Record<string, string> = { E0: 'E0 unverified', E1: 'E1 quarantined', E2: 'E2 provisional', E3: 'E3 platform-verified', E4: 'E4 hardware', E5: 'E5 tripartite' };
  return <Badge tone={tone}>{label[g] ?? g}</Badge>;
}

export function Money({ minor, compact, className }: { minor: number | null | undefined; compact?: boolean; className?: string }) {
  return <span className={cx('tabular', className)}>{money(minor, { compact })}</span>;
}

export function KeyVal({ items, cols = 2 }: { items: Array<[ReactNode, ReactNode]>; cols?: 1 | 2 | 3 }) {
  return (
    <dl className={cx('grid gap-x-6 gap-y-3', cols === 1 ? 'grid-cols-1' : cols === 2 ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1 sm:grid-cols-3')}>
      {items.map(([k, v], i) => (
        <div key={i} className="min-w-0">
          <dt className="text-xs text-ink-3">{k}</dt>
          <dd className="mt-0.5 break-words text-sm font-medium text-ink">{v ?? '—'}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface Column<T> {
  key: string;
  header: ReactNode;
  render: (row: T) => ReactNode;
  className?: string;
  align?: 'left' | 'right' | 'center';
}

export function Table<T>({ columns, rows, onRowClick, empty, dense, rowKey }: { columns: Column<T>[]; rows: T[]; onRowClick?: (row: T) => void; empty?: ReactNode; dense?: boolean; rowKey?: (row: T, i: number) => string }) {
  if (!rows.length) return <>{empty ?? <Empty title="Nothing here yet" />}</>;
  return (
    <div className="scroll-thin overflow-x-auto">
      <table className="w-full border-collapse text-sm">
        <thead>
          <tr className="border-b border-line text-left text-xs uppercase tracking-wide text-ink-3">
            {columns.map((c) => (
              <th key={c.key} className={cx('whitespace-nowrap px-3 py-2 font-medium', c.align === 'right' && 'text-right', c.align === 'center' && 'text-center', c.className)}>{c.header}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={rowKey ? rowKey(r, i) : i} onClick={onRowClick ? () => onRowClick(r) : undefined} className={cx('border-b border-line/70 last:border-0', onRowClick && 'cursor-pointer hover:bg-slate-50')}>
              {columns.map((c) => (
                <td key={c.key} className={cx('px-3 align-middle', dense ? 'py-1.5' : 'py-2.5', c.align === 'right' && 'text-right tabular', c.align === 'center' && 'text-center', c.className)}>{c.render(r)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

// ---------------------------------------------------------------- feedback & states
export function Empty({ title, body, icon, action }: { title: string; body?: ReactNode; icon?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center gap-2 px-4 py-10 text-center">
      {icon && <div className="grid h-12 w-12 place-items-center rounded-full bg-slate-100 text-ink-3">{icon}</div>}
      <div className="text-sm font-medium text-ink">{title}</div>
      {body && <div className="max-w-md text-sm text-ink-3">{body}</div>}
      {action}
    </div>
  );
}

export function Loading({ label = 'Loading…', className }: { label?: string; className?: string }) {
  return (
    <div className={cx('fm-fade space-y-3 py-4', className)} role="status" aria-label={label}>
      <div className="fm-skeleton h-5 w-1/3" />
      <div className="grid gap-3 sm:grid-cols-3"><div className="fm-skeleton h-20" /><div className="fm-skeleton h-20" /><div className="fm-skeleton h-20" /></div>
      <div className="fm-skeleton h-4 w-full" />
      <div className="fm-skeleton h-4 w-5/6" />
      <div className="fm-skeleton h-4 w-2/3" />
      <span className="sr-only">{label}</span>
    </div>
  );
}

export function ErrorState({ error, retry }: { error: unknown; retry?: () => void }) {
  return (
    <div className="flex flex-col items-center gap-2 rounded-xl border border-red-200 bg-red-50 px-4 py-6 text-center" role="alert">
      <XCircle className="text-critical" aria-hidden />
      <div className="text-sm font-medium text-red-900">{errorMessage(error)}</div>
      {retry && <Button size="sm" variant="secondary" onClick={retry}>Try again</Button>}
    </div>
  );
}

export function Callout({ tone = 'info', title, children, icon }: { tone?: 'info' | 'warn' | 'bad' | 'good'; title?: ReactNode; children?: ReactNode; icon?: ReactNode }) {
  const t = { info: 'border-sky-200 bg-sky-50 text-sky-900', warn: 'border-amber-200 bg-amber-50 text-amber-900', bad: 'border-red-200 bg-red-50 text-red-900', good: 'border-green-200 bg-green-50 text-green-900' }[tone];
  const I = icon ?? (tone === 'good' ? <CheckCircle2 size={18} /> : tone === 'bad' ? <ShieldAlert size={18} /> : tone === 'warn' ? <AlertTriangle size={18} /> : <Info size={18} />);
  return (
    <div className={cx('flex gap-3 rounded-xl border px-4 py-3 text-sm', t)} role={tone === 'bad' ? 'alert' : undefined}>
      <span className="mt-0.5 shrink-0" aria-hidden>{I}</span>
      <div className="min-w-0">
        {title && <div className="font-semibold">{title}</div>}
        {children && <div className={title ? 'mt-0.5 opacity-90' : ''}>{children}</div>}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- inputs
type BtnProps = ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'ghost' | 'danger' | 'success'; size?: 'sm' | 'md' | 'lg'; loading?: boolean; icon?: ReactNode };
export function Button({ variant = 'primary', size = 'md', loading, icon, children, className, disabled, ...rest }: BtnProps) {
  const v = {
    primary: 'bg-ink text-white hover:bg-slate-800 focus-visible:outline-ink',
    secondary: 'border border-line bg-white text-ink hover:bg-slate-50',
    ghost: 'text-ink-2 hover:bg-slate-100',
    danger: 'bg-critical text-white hover:bg-red-700',
    success: 'bg-green-700 text-white hover:bg-green-800',
  }[variant];
  const s = { sm: 'h-8 px-3 text-xs', md: 'h-9 px-3.5 text-sm', lg: 'h-12 px-5 text-base' }[size];
  return (
    <button className={cx('inline-flex items-center justify-center gap-1.5 rounded-lg font-medium transition-[background-color,color,transform,box-shadow] duration-150 active:scale-[0.97] focus-visible:outline-2 focus-visible:outline-offset-2 disabled:cursor-not-allowed disabled:opacity-50', v, s, className)} disabled={disabled || loading} {...rest}>
      {loading ? <Loader2 size={size === 'lg' ? 18 : 14} className="animate-spin" aria-hidden /> : icon}
      {children}
    </button>
  );
}

export function Field({ label, hint, error, children, className }: { label: ReactNode; hint?: ReactNode; error?: string | null; children: ReactNode; className?: string }) {
  return (
    <label className={cx('block', className)}>
      <span className="mb-1 block text-xs font-medium text-ink-2">{label}</span>
      {children}
      {error ? <span className="mt-1 block text-xs text-critical">{error}</span> : hint ? <span className="mt-1 block text-xs text-ink-3">{hint}</span> : null}
    </label>
  );
}

const inputCls = 'block w-full rounded-lg border border-line bg-white px-3 py-2 text-sm text-ink shadow-sm placeholder:text-slate-400 focus:border-sky-500 focus:outline-none focus:ring-2 focus:ring-sky-200 disabled:bg-slate-50';
export function Input(p: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...p} className={cx(inputCls, p.className)} />;
}
export function Select({ children, ...p }: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...p} className={cx(inputCls, 'pr-8', p.className)}>{children}</select>;
}
export function Textarea(p: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...p} className={cx(inputCls, p.className)} />;
}

// Cross-fade a state change with the View Transitions API where the browser has it; plain update elsewhere.
export function switchView(update: () => void) {
  const d = document as Document & { startViewTransition?: (cb: () => void) => unknown };
  if (!d.startViewTransition || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return update();
  d.startViewTransition(() => flushSync(update));
}

export function Tabs({ tabs, value, onChange }: { tabs: Array<{ value: string; label: ReactNode; count?: number }>; value: string; onChange: (v: string) => void }) {
  return (
    <div className="scroll-thin -mx-1 mb-4 flex gap-1 overflow-x-auto border-b border-line px-1" role="tablist">
      {tabs.map((t) => (
        <button key={t.value} role="tab" aria-selected={value === t.value} onClick={() => switchView(() => onChange(t.value))} className={cx('-mb-px whitespace-nowrap border-b-2 px-3 py-2 text-sm font-medium transition-colors', value === t.value ? 'border-ink text-ink' : 'border-transparent text-ink-3 hover:text-ink')}>
          {t.label}
          {t.count !== undefined && <span className="ml-1.5 rounded-full bg-slate-100 px-1.5 py-0.5 text-xs text-ink-3">{t.count}</span>}
        </button>
      ))}
    </div>
  );
}

export function Modal({ open, onClose, title, children, footer, wide }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [open, onClose]);
  if (!open) return null;
  // Portalled to <body>: animated page wrappers create their own stacking context, which would trap the sheet under fixed navs.
  return createPortal(
    <div className="fm-fade fixed inset-0 z-50 flex items-end justify-center bg-slate-900/40 p-0 backdrop-blur-[2px] sm:items-center sm:p-4" onMouseDown={onClose} role="dialog" aria-modal="true">
      <div className={cx('fm-sheet max-h-[92vh] w-full overflow-hidden rounded-t-2xl bg-white shadow-xl sm:rounded-2xl', wide ? 'sm:max-w-3xl' : 'sm:max-w-lg')} onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between border-b border-line px-5 py-3">
          <h3 className="text-base font-semibold">{title}</h3>
          <button onClick={onClose} className="rounded-md p-1 text-ink-3 hover:bg-slate-100" aria-label="Close"><X size={18} /></button>
        </div>
        <div className="scroll-thin max-h-[70vh] overflow-y-auto px-5 py-4">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-line bg-slate-50 px-5 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

// ---------------------------------------------------------------- toasts
interface ToastItem { id: number; tone: 'good' | 'bad' | 'info'; text: string }
const ToastCtx = createContext<{ push: (tone: ToastItem['tone'], text: string) => void }>({ push: () => undefined });

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const push = useCallback((tone: ToastItem['tone'], text: string) => {
    const id = Date.now() + Math.random();
    setItems((x) => [...x.slice(-3), { id, tone, text }]);
    setTimeout(() => setItems((x) => x.filter((t) => t.id !== id)), 5000);
  }, []);
  return (
    <ToastCtx.Provider value={{ push }}>
      {children}
      <div className="pointer-events-none fixed inset-x-0 bottom-4 z-[60] flex flex-col items-center gap-2 px-4" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={cx('fm-toast pointer-events-auto flex max-w-md items-start gap-2 rounded-xl px-4 py-3 text-sm shadow-lg', t.tone === 'good' ? 'bg-green-800 text-white' : t.tone === 'bad' ? 'bg-red-700 text-white' : 'bg-ink text-white')}>
            {t.tone === 'good' ? <CheckCircle2 size={16} className="mt-0.5 shrink-0" /> : t.tone === 'bad' ? <XCircle size={16} className="mt-0.5 shrink-0" /> : <Info size={16} className="mt-0.5 shrink-0" />}
            <span>{t.text}</span>
          </div>
        ))}
      </div>
    </ToastCtx.Provider>
  );
}

export function useToast() {
  const { push } = useContext(ToastCtx);
  return { success: (t: string) => push('good', t), error: (e: unknown) => push('bad', errorMessage(e)), info: (t: string) => push('info', t) };
}

export function Countdown({ to, onDone, className }: { to: string | Date; onDone?: () => void; className?: string }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const h = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(h);
  }, []);
  const ms = new Date(to).getTime() - now;
  useEffect(() => {
    if (ms <= 0) onDone?.();
  }, [ms <= 0]); // eslint-disable-line react-hooks/exhaustive-deps
  if (ms <= 0) return <span className={className}>expired</span>;
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return <span className={cx('tabular', className)}>{h ? `${h}h ` : ''}{String(m).padStart(2, '0')}:{String(s % 60).padStart(2, '0')}</span>;
}

export function Progress({ value, tone = 'brand' }: { value: number; tone?: 'brand' | 'good' | 'warn' | 'bad' }) {
  const c = tone === 'good' ? 'bg-green-600' : tone === 'warn' ? 'bg-amber-500' : tone === 'bad' ? 'bg-red-600' : 'bg-sky-600';
  return (
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-200" role="progressbar" aria-valuenow={Math.round(value)} aria-valuemin={0} aria-valuemax={100}>
      <div className={cx('h-full rounded-full transition-all', c)} style={{ width: `${Math.max(0, Math.min(100, value))}%` }} />
    </div>
  );
}

export { money };
