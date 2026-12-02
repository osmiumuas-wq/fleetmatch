import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, CircleDot, Plus, Recycle, Ruler } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction } from '../../lib/hooks';
import { dateOnly, dateTime, money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Empty, Field, Grid, Input, Loading, Modal, Page, Select, Stat, Table, Tabs, cx } from '../../components/ui';

type Any = Record<string, any>;

const tread = (mm: number | null) => (mm === null ? 'bg-slate-100 text-ink-3' : mm <= 1.6 ? 'bg-red-600 text-white' : mm <= 3 ? 'bg-amber-400 text-amber-950' : mm <= 6 ? 'bg-amber-100 text-amber-900' : 'bg-green-100 text-green-900');

export default function Tyres() {
  const { can } = useAuth();
  const manage = can('fleet:manage');
  const [tab, setTab] = useState('trucks');
  const [act, setAct] = useState<{ tyre: Any | null; vehicle?: Any; position?: string } | null>(null);
  const [add, setAdd] = useState(false);
  const q = useQuery({ queryKey: ['tyres'], queryFn: () => api.get<Any>('/api/v1/fleet/tyres') });
  if (q.isLoading) return <Loading />;
  const d = q.data!;
  const fitted = (d.vehicles as Any[]).flatMap((v) => v.positions.filter((p: Any) => p.tyre).map((p: Any) => p.tyre));
  const bad = (d.alerts as Any[]).filter((a) => a.level === 'bad');
  const reg = (id: string) => (d.vehicles as Any[]).find((v) => v.id === id)?.regNo ?? '—';
  return (
    <Page title="Tyres" subtitle="Every tyre by serial number: where it is fitted, tread left, kilometres run, retreads and what it really costs per 1,000 km — so you buy the brand that lasts, not the cheapest one." actions={manage && <Button icon={<Plus size={15} />} onClick={() => setAdd(true)}>Add tyre</Button>}>
      {bad.length > 0 && <div className="mb-3"><Callout tone="bad" icon={<AlertTriangle size={18} />} title={`${bad.length} tyre(s) below the 1.6 mm legal tread`}>{bad.map((a) => `${reg(a.vehicleId)} ${a.position}`).join(', ')} — unsafe and a fine at any RTO check. Replace before the next trip.</Callout></div>}
      <Grid cols={4}>
        <Stat label="Tyres fitted" value={fitted.length} hint={`${d.stock.length} in stock or at retreader`} icon={<CircleDot size={16} />} />
        <Stat label="Need attention" value={(d.alerts as Any[]).length} hint="tread, rotation or inspection" icon={<AlertTriangle size={16} />} tone={bad.length ? 'bad' : d.alerts.length ? 'warn' : 'good'} />
        <Stat label="Average tread" value={fitted.length ? `${(fitted.reduce((s: number, t: Any) => s + (t.treadMm ?? 0), 0) / fitted.length).toFixed(1)} mm` : '—'} icon={<Ruler size={16} />} />
        <Stat label="Best value brand" value={d.brands[0]?.brand ?? '—'} hint={d.brands[0]?.costPer1000KmMinor ? `${money(d.brands[0].costPer1000KmMinor)} per 1,000 km` : 'needs more km'} icon={<Recycle size={16} />} tone="good" />
      </Grid>
      <div className="mt-4">
        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'trucks', label: 'By truck', count: d.vehicles.length }, { value: 'alerts', label: 'Alerts', count: d.alerts.length }, { value: 'stock', label: 'Stock & retread', count: d.stock.length }, { value: 'brands', label: 'Brand cost per km' }]} />
        {tab === 'trucks' && (
          <div className="grid gap-4 lg:grid-cols-2">
            {(d.vehicles as Any[]).map((v) => (
              <Card key={v.id} title={v.regNo} subtitle={`${v.vehicleClass} · odometer ${Number(v.odometerKm).toLocaleString('en-IN')} km`}>
                <Axles v={v} onPick={(p) => manage && setAct({ tyre: p.tyre, vehicle: v, position: p.position })} />
              </Card>
            ))}
            {!d.vehicles.length && <Card><Empty title="No trucks yet" /></Card>}
          </div>
        )}
        {tab === 'alerts' && (
          <Card padded={false}>
            <Table rows={d.alerts} empty={<Empty title="Nothing due" body="Tread, rotation and inspection all within limits." />} columns={[
              { key: 'v', header: 'Truck · wheel', render: (a: Any) => <span className="font-medium">{reg(a.vehicleId)} · {a.position}</span> },
              { key: 's', header: 'Tyre', render: (a: Any) => <span className="font-mono text-xs">{a.serial}</span> },
              { key: 't', header: 'Issue', render: (a: Any) => <Badge tone={a.level === 'bad' ? 'bad' : 'warn'}>{a.text}</Badge> },
              { key: 'x', header: '', align: 'right', render: (a: Any) => manage && <Button size="sm" variant="secondary" onClick={() => setAct({ tyre: fitted.find((t: Any) => t.id === a.tyreId) ?? null })}>Act</Button> },
            ]} />
          </Card>
        )}
        {tab === 'stock' && (
          <Card padded={false}>
            <Table rows={d.stock} empty={<Empty title="No tyres in stock" />} columns={[
              { key: 's', header: 'Serial', render: (t: Any) => <span className="font-mono text-xs">{t.serial}</span> },
              { key: 'b', header: 'Tyre', render: (t: Any) => <div><div className="font-medium">{t.brand} {t.model ?? ''}</div><div className="text-xs text-ink-3">{t.size} · bought {dateOnly(t.purchasedOn)}</div></div> },
              { key: 'st', header: 'Status', render: (t: Any) => <Badge tone={t.status === 'AT_RETREAD' ? 'warn' : 'neutral'}>{titleCase(t.status)}</Badge> },
              { key: 'tr', header: 'Tread', align: 'right', render: (t: Any) => (t.treadMm === null ? '—' : `${t.treadMm} mm`) },
              { key: 'r', header: 'Retreads', align: 'right', render: (t: Any) => t.retreads },
              { key: 'k', header: 'Km run', align: 'right', render: (t: Any) => t.kmOnTyre.toLocaleString('en-IN') },
              { key: 'x', header: '', align: 'right', render: (t: Any) => manage && <Button size="sm" variant="secondary" onClick={() => setAct({ tyre: t })}>Act</Button> },
            ]} />
          </Card>
        )}
        {tab === 'brands' && (
          <Card padded={false} subtitle="Purchase plus retread cost divided by kilometres actually run, across every tyre of that brand you have owned — fitted, in stock and scrapped. Lower is better.">
            <Table rows={d.brands} columns={[
              { key: 'b', header: 'Brand', render: (b: Any) => <span className="font-medium">{b.brand}</span> },
              { key: 'n', header: 'Tyres', align: 'right', render: (b: Any) => b.tyres },
              { key: 'k', header: 'Km run', align: 'right', render: (b: Any) => b.km.toLocaleString('en-IN') },
              { key: 's', header: 'Spend', align: 'right', render: (b: Any) => money(b.spend, { compact: true }) },
              { key: 'c', header: 'Per 1,000 km', align: 'right', render: (b: Any) => <span className={cx('font-medium', b.brand === d.brands[0]?.brand && 'text-green-800')}>{b.costPer1000KmMinor ? money(b.costPer1000KmMinor) : '—'}</span> },
              { key: 'x', header: 'Scrapped', align: 'right', render: (b: Any) => b.scrapped },
            ]} />
          </Card>
        )}
      </div>
      <AddTyre open={add} onClose={() => setAdd(false)} />
      <TyreAction ctx={act} stock={d.stock} vehicles={d.vehicles} onClose={() => setAct(null)} />
    </Page>
  );
}

function Axles({ v, onPick }: { v: Any; onPick: (p: Any) => void }) {
  const axles = new Map<string, Any[]>();
  for (const p of v.positions as Any[]) {
    const a = p.position.split('-')[0];
    axles.set(a, [...(axles.get(a) ?? []), p]);
  }
  return (
    <div className="space-y-2">
      {[...axles.entries()].map(([axle, ps]) => (
        <div key={axle} className="flex items-center gap-2">
          <span className="w-16 shrink-0 text-xs text-ink-3">{axle === 'A1' ? 'Steer' : `Axle ${axle.slice(1)}`}</span>
          <div className={cx('grid flex-1 gap-1.5', ps.length === 2 ? 'grid-cols-2' : 'grid-cols-4')}>
            {ps.map((p: Any) => (
              <button key={p.position} type="button" onClick={() => onPick(p)} title={p.tyre ? `${p.tyre.brand} ${p.tyre.serial}` : 'Empty'} className={cx('rounded-lg px-2 py-1.5 text-left text-[11px] leading-tight transition hover:ring-2 hover:ring-sky-300', p.tyre ? tread(p.tyre.treadMm) : 'border border-dashed border-line text-ink-3')}>
                <div className="font-semibold">{p.position.split('-')[1]}</div>
                {p.tyre ? <><div>{p.tyre.treadMm ?? '—'} mm</div><div className="truncate opacity-80">{p.tyre.brand}{p.tyre.alerts.length ? ' ⚠' : ''}</div></> : <div>empty</div>}
              </button>
            ))}
          </div>
        </div>
      ))}
      <div className="flex flex-wrap gap-2 pt-1 text-[10px] text-ink-3"><span className="rounded bg-green-100 px-1.5">&gt; 6 mm</span><span className="rounded bg-amber-100 px-1.5">3–6 mm</span><span className="rounded bg-amber-400 px-1.5 text-amber-950">≤ 3 mm retread</span><span className="rounded bg-red-600 px-1.5 text-white">≤ 1.6 mm illegal</span></div>
    </div>
  );
}

function AddTyre({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [f, setF] = useState({ serial: '', brand: 'MRF', model: '', size: '10.00 R20', cost: '', vendor: '' });
  const go = useAction(() => api.post('/api/v1/fleet/tyres', { serial: f.serial.trim(), brand: f.brand, model: f.model || undefined, size: f.size, costMinor: Math.round(Number(f.cost) * 100), vendor: f.vendor || undefined }), { success: 'Tyre added to stock', invalidate: [['tyres']], onSuccess: () => { setF({ ...f, serial: '', cost: '' }); onClose(); } });
  return (
    <Modal open={open} onClose={onClose} title="Add tyre to stock" footer={<Button loading={go.isPending} disabled={f.serial.trim().length < 4 || !(Number(f.cost) > 0)} onClick={() => go.mutate(undefined)}>Add</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Serial number (on the sidewall)"><Input value={f.serial} onChange={(e) => setF({ ...f, serial: e.target.value.toUpperCase() })} /></Field>
        <Field label="Brand"><Input value={f.brand} onChange={(e) => setF({ ...f, brand: e.target.value })} /></Field>
        <Field label="Model (optional)"><Input value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })} /></Field>
        <Field label="Size"><Input value={f.size} onChange={(e) => setF({ ...f, size: e.target.value })} /></Field>
        <Field label="Price paid (₹)"><Input inputMode="numeric" value={f.cost} onChange={(e) => setF({ ...f, cost: e.target.value.replace(/[^\d.]/g, '') })} /></Field>
        <Field label="Dealer (optional)"><Input value={f.vendor} onChange={(e) => setF({ ...f, vendor: e.target.value })} /></Field>
      </div>
    </Modal>
  );
}

function TyreAction({ ctx, stock, vehicles, onClose }: { ctx: { tyre: Any | null; vehicle?: Any; position?: string } | null; stock: Any[]; vehicles: Any[]; onClose: () => void }) {
  const t = ctx?.tyre ?? null;
  const fittedNow = t?.status === 'FITTED';
  const options = !t ? ['FIT'] : fittedNow ? ['INSPECT', 'ROTATE', 'REMOVE', 'SCRAP'] : t.status === 'AT_RETREAD' ? ['RETREAD_BACK'] : ['FIT', 'INSPECT', 'RETREAD_OUT', 'SCRAP'];
  const [action, setAction] = useState('');
  const [f, setF] = useState<Any>({});
  const a = action || options[0]!;
  const vehicle = vehicles.find((v) => v.id === (f.vehicleId ?? ctx?.vehicle?.id ?? t?.vehicleId));
  const tyreId = t?.id ?? f.stockId;
  const hist = useQuery({ queryKey: ['tyre-history', t?.id], queryFn: () => api.get<Any[]>(`/api/v1/fleet/tyres/${t!.id}/history`), enabled: !!t });
  const go = useAction(() => api.post(`/api/v1/fleet/tyres/${tyreId}/action`, {
    action: a,
    ...(a === 'FIT' ? { vehicleId: vehicle?.id, position: f.position ?? ctx?.position } : {}),
    ...(a === 'ROTATE' ? { position: f.position } : {}),
    ...(f.odo ? { odometerKm: Math.round(Number(f.odo)) } : {}),
    ...(f.tread ? { treadMm: Number(f.tread) } : {}),
    ...(f.psi ? { pressurePsi: Math.round(Number(f.psi)) } : {}),
    ...(f.cost ? { costMinor: Math.round(Number(f.cost) * 100) } : {}),
    ...(f.note ? { note: f.note } : {}),
  }), { success: 'Tyre updated', invalidate: [['tyres'], ['tyre-history']], onSuccess: () => { setF({}); setAction(''); onClose(); } });
  const close = () => { setF({}); setAction(''); onClose(); };
  const freePositions = (vehicle?.positions ?? []).filter((p: Any) => !p.tyre || p.tyre.id === t?.id).map((p: Any) => p.position);
  const label: Record<string, string> = { FIT: 'Fit to truck', INSPECT: 'Record inspection', ROTATE: 'Move to another wheel', REMOVE: 'Remove to stock', SCRAP: 'Scrap', RETREAD_OUT: 'Send for retreading', RETREAD_BACK: 'Back from retreader' };
  return (
    <Modal open={!!ctx} onClose={close} wide title={t ? `${t.brand} ${t.model ?? ''} · ${t.serial}` : `Fit a tyre · ${ctx?.vehicle?.regNo ?? ''} ${ctx?.position ?? ''}`} footer={<Button loading={go.isPending} disabled={!tyreId || (a === 'INSPECT' && !f.tread) || (a === 'ROTATE' && !f.position)} onClick={() => go.mutate(undefined)}>{label[a]}</Button>}>
      {t && <p className="mb-3 text-sm text-ink-2">{t.size} · {t.treadMm ?? '—'} mm tread · {t.kmOnTyre.toLocaleString('en-IN')} km run · {t.retreads} retread(s){t.costPer1000KmMinor ? ` · ${money(t.costPer1000KmMinor)} per 1,000 km` : ''}</p>}
      <div className="mb-3 flex flex-wrap gap-1">{options.map((o) => <Button key={o} size="sm" variant={a === o ? 'primary' : 'ghost'} onClick={() => setAction(o)}>{label[o]}</Button>)}</div>
      <div className="grid gap-3 sm:grid-cols-3">
        {!t && <Field label="Tyre from stock" className="sm:col-span-3"><Select value={f.stockId ?? ''} onChange={(e) => setF({ ...f, stockId: e.target.value })}><option value="">Choose…</option>{stock.filter((s) => s.status === 'IN_STOCK').map((s) => <option key={s.id} value={s.id}>{s.serial} · {s.brand} {s.size} · {s.treadMm ?? '—'} mm</option>)}</Select></Field>}
        {a === 'FIT' && !ctx?.vehicle && <Field label="Truck"><Select value={f.vehicleId ?? ''} onChange={(e) => setF({ ...f, vehicleId: e.target.value, position: undefined })}><option value="">Choose…</option>{vehicles.map((v) => <option key={v.id} value={v.id}>{v.regNo}</option>)}</Select></Field>}
        {(a === 'ROTATE' || (a === 'FIT' && !ctx?.position)) && <Field label="Wheel position"><Select value={f.position ?? ''} onChange={(e) => setF({ ...f, position: e.target.value })}><option value="">Choose…</option>{freePositions.filter((p: string) => p !== t?.position).map((p: string) => <option key={p} value={p}>{p}</option>)}</Select></Field>}
        {['FIT', 'ROTATE', 'REMOVE', 'SCRAP', 'INSPECT'].includes(a) && <Field label="Odometer (km)" hint="Updates the truck"><Input inputMode="numeric" value={f.odo ?? ''} onChange={(e) => setF({ ...f, odo: e.target.value.replace(/\D/g, '') })} /></Field>}
        {['INSPECT', 'RETREAD_BACK', 'REMOVE', 'FIT'].includes(a) && <Field label="Tread depth (mm)"><Input inputMode="decimal" value={f.tread ?? ''} onChange={(e) => setF({ ...f, tread: e.target.value })} /></Field>}
        {a === 'INSPECT' && <Field label="Pressure (psi)"><Input inputMode="numeric" value={f.psi ?? ''} onChange={(e) => setF({ ...f, psi: e.target.value.replace(/\D/g, '') })} /></Field>}
        {a === 'RETREAD_BACK' && <Field label="Retread cost (₹)"><Input inputMode="numeric" value={f.cost ?? ''} onChange={(e) => setF({ ...f, cost: e.target.value.replace(/[^\d.]/g, '') })} /></Field>}
        {a === 'SCRAP' && <Field label="Reason" className="sm:col-span-2"><Input value={f.note ?? ''} onChange={(e) => setF({ ...f, note: e.target.value })} /></Field>}
      </div>
      {t && (hist.data ?? []).length > 0 && (
        <div className="mt-4 border-t border-line pt-3">
          <div className="mb-1 text-xs font-semibold text-ink-3">History</div>
          <ul className="max-h-40 space-y-1 overflow-y-auto text-xs">{(hist.data ?? []).map((e) => <li key={e.id} className="flex justify-between gap-2"><span>{titleCase(e.kind)}{e.registration_no ? ` · ${e.registration_no} ${e.position ?? ''}` : ''}{e.tread_mm !== null ? ` · ${e.tread_mm} mm` : ''}</span><span className="text-ink-3">{dateTime(e.at)}</span></li>)}</ul>
        </div>
      )}
    </Modal>
  );
}
