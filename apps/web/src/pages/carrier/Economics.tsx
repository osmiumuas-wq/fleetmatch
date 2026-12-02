import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Fuel, Gauge, IndianRupee, Route, Settings2, TrendingDown, TrendingUp } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction } from '../../lib/hooks';
import { km, money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Empty, Field, Grid, Input, Loading, Modal, Page, Select, Stat, Table, Tabs } from '../../components/ui';
import { HBars } from '../../components/charts';

type Any = Record<string, any>;

// Signed rupees that never wrap: −₹1.62 L rather than ₹-1.62 L.
const pnl = (v: number, compact = false) => <span className="whitespace-nowrap">{v < 0 ? '−' : ''}{money(Math.abs(v), { compact })}</span>;

export default function Economics() {
  const { can } = useAuth();
  const [days, setDays] = useState('30');
  const [tab, setTab] = useState('trucks');
  const [edit, setEdit] = useState<Any | null>(null);
  const q = useQuery({ queryKey: ['economics', days], queryFn: () => api.get<Any>(`/api/v1/economics?days=${days}`) });
  const fuel = useQuery({ queryKey: ['fuel-anomalies'], queryFn: () => api.get<Any[]>('/api/v1/fuel/anomalies'), enabled: tab === 'fuel' });
  const prices = useQuery({ queryKey: ['fuel-prices'], queryFn: () => api.get<Any[]>('/api/v1/fuel/prices'), enabled: tab === 'fuel' });
  if (q.isLoading) return <Loading label="Working out what every truck really earned…" />;
  const d = q.data!;
  const t = d.totals;
  const kmAll = t.loadedKm + t.emptyKm;
  const margin = t.revenueMinor ? (t.profitMinor / t.revenueMinor) * 100 : 0;
  const defaults = (d.profiles as Any[]).filter((p) => !p.custom).length;
  const idle = (d.trucks as Any[]).filter((r) => r.trips === 0);
  return (
    <Page title="Truck economics" subtitle="What each truck and trip actually earned after diesel, tolls, tyres, driver pay, fines and the EMI — from your real payouts, FASTag debits and fuel logs." actions={<Select className="w-36" value={days} onChange={(e) => setDays(e.target.value)}><option value="30">Last 30 days</option><option value="60">Last 60 days</option><option value="90">Last 90 days</option></Select>}>
      {idle.length > 0 && <div className="mb-3"><Callout tone="warn" title={`${idle.length} truck(s) had no FleetMatch trips in ${days} days`}>{idle.map((r) => r.regNo).join(', ')} carry {money(-idle.reduce((s, r) => s + r.profitMinor, 0), { compact: true })} of EMI, insurance, permits and salary for the period with no FleetMatch freight against it. Loads found elsewhere are not counted here; put idle trucks on the load board or backhaul matches.</Callout></div>}
      {defaults > 0 && <div className="mb-4"><Callout tone="info" title={`${defaults} truck(s) use standard cost figures`}>Enter each truck's real EMI, insurance, salary and mileage (Cost profiles tab) for exact profit numbers. Until then FleetMatch uses typical figures for the vehicle size.</Callout></div>}
      <Grid cols={4}>
        <Stat label="Revenue" value={money(t.revenueMinor, { compact: true })} icon={<IndianRupee size={16} />} />
        <Stat label="Profit" value={pnl(t.profitMinor, true)} hint={`${margin.toFixed(1)}% margin`} icon={t.profitMinor >= 0 ? <TrendingUp size={16} /> : <TrendingDown size={16} />} tone={t.profitMinor >= 0 ? 'good' : 'bad'} />
        <Stat label="Empty running" value={`${kmAll ? Math.round((t.emptyKm / kmAll) * 100) : 0}%`} hint={`${km(t.emptyKm)} empty of ${km(kmAll)}`} icon={<Route size={16} />} tone={kmAll && t.emptyKm / kmAll > 0.25 ? 'warn' : 'neutral'} />
        <Stat label="Earned per km driven" value={kmAll ? money(Math.round(t.revenueMinor / kmAll)) : '—'} hint={`costs ${kmAll ? money(Math.round(t.costMinor / kmAll)) : '—'}/km`} icon={<Gauge size={16} />} />
      </Grid>
      <div className="mt-4">
        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'trucks', label: 'By truck' }, { value: 'trips', label: 'By trip', count: d.trips.length }, { value: 'costs', label: 'Cost profiles' }, { value: 'fuel', label: 'Diesel & fuel checks' }]} />
        {tab === 'trucks' && (
          <div className="grid gap-4 xl:grid-cols-3">
            <Card className="xl:col-span-2" padded={false} subtitle="Worst performer first. Idle trucks still carry their EMI, insurance and salary.">
              <Table rows={d.trucks} columns={[
                { key: 'r', header: 'Truck', render: (r: Any) => <div><div className="font-medium">{r.regNo}</div><div className="text-xs text-ink-3">{r.vehicleClass}{r.customCosts ? '' : ' · standard costs'}</div></div> },
                { key: 'n', header: 'Trips', align: 'right', render: (r: Any) => r.trips },
                { key: 'u', header: 'Utilisation', align: 'right', render: (r: Any) => <span className={r.utilisationPct < 50 ? 'text-amber-700' : ''}>{r.utilisationPct}%</span> },
                { key: 'e', header: 'Empty km', align: 'right', render: (r: Any) => <span className={r.emptyPct > 30 ? 'text-amber-700' : ''}>{r.emptyPct}%</span> },
                { key: 'v', header: 'Revenue', align: 'right', render: (r: Any) => money(r.revenueMinor, { compact: true }) },
                { key: 'p', header: 'Profit', align: 'right', render: (r: Any) => <span className={r.profitMinor < 0 ? 'font-medium text-critical' : 'font-medium text-green-800'}>{pnl(r.profitMinor, true)}</span> },
                { key: 'b', header: 'Break-even', align: 'right', render: (r: Any) => `${money(r.breakEvenPerKmMinor)}/km` },
              ]} />
            </Card>
            <Card title="Profit by truck">
              <HBars format={(v) => money(v, { compact: true })} data={(d.trucks as Any[]).filter((r) => r.revenueMinor > 0).map((r) => ({ label: r.regNo, value: Math.max(0, r.profitMinor), hint: r.profitMinor < 0 ? `loss ${money(-r.profitMinor, { compact: true })}` : `${r.marginPct}% margin` }))} />
              <p className="mt-3 text-xs text-ink-3">Losses are shown in the table; bars show positive profit only.</p>
            </Card>
          </div>
        )}
        {tab === 'trips' && (
          <Card padded={false} subtitle="Actual figures where FleetMatch has them (FASTag debits, fuel logs, expenses, driver pay, fines); estimates are marked.">
            <Table rows={d.trips} empty={<Empty title="No trips in this period" />} columns={[
              { key: 't', header: 'Trip', render: (r: Any) => <div><div className="font-medium">{r.ref}</div><div className="text-xs text-ink-3">{r.regNo} · {r.lane}</div></div> },
              { key: 'k', header: 'Km (empty)', align: 'right', render: (r: Any) => <span>{r.loadedKm}<span className="text-ink-3"> (+{r.emptyKm})</span></span> },
              { key: 'v', header: 'Freight', align: 'right', render: (r: Any) => money(r.revenueMinor) },
              { key: 'f', header: 'Diesel', align: 'right', render: (r: Any) => <span>{money(r.costs.fuel)}{!r.costs.fuelActual && <span className="text-[10px] text-ink-3"> est</span>}</span> },
              { key: 'to', header: 'Tolls', align: 'right', render: (r: Any) => <span>{money(r.costs.tolls)}{!r.costs.tollsActual && <span className="text-[10px] text-ink-3"> est</span>}</span> },
              { key: 'o', header: 'Other', align: 'right', render: (r: Any) => money(r.costs.wear + r.costs.fixed + r.costs.expenses + r.costs.driverPay + r.costs.fines) },
              { key: 'p', header: 'Profit', align: 'right', render: (r: Any) => <span className={r.profitMinor < 0 ? 'font-medium text-critical' : 'font-medium text-green-800'}>{pnl(r.profitMinor)}</span> },
              { key: 'pk', header: '₹/km', align: 'right', render: (r: Any) => <span className="text-xs">{money(r.perKmMinor)} vs {money(r.costPerKmMinor)}</span> },
            ]} />
          </Card>
        )}
        {tab === 'costs' && (
          <Card padded={false} subtitle="Your numbers drive the profit figures here and the profit badge on every load in the load board.">
            <Table rows={d.profiles} columns={[
              { key: 'r', header: 'Truck', render: (p: Any) => <div><div className="font-medium">{p.regNo}</div><div className="text-xs text-ink-3">{titleCase(p.vehicleClass)}</div></div> },
              { key: 's', header: 'Source', render: (p: Any) => <Badge tone={p.custom ? 'good' : 'neutral'}>{p.custom ? 'your figures' : 'standard'}</Badge> },
              { key: 'f', header: 'Diesel/km', align: 'right', render: (p: Any) => money(p.perKm.fuel) },
              { key: 'v', header: 'Running/km', align: 'right', render: (p: Any) => money(p.perKm.variable) },
              { key: 'x', header: 'Fixed/km', align: 'right', render: (p: Any) => money(p.perKm.fixed) },
              { key: 't', header: 'Total/km', align: 'right', render: (p: Any) => <span className="font-medium">{money(p.perKm.total)}</span> },
              { key: 'a', header: '', align: 'right', render: (p: Any) => (can('fleet:manage') || can('finance:manage')) && <Button size="sm" variant="secondary" icon={<Settings2 size={13} />} onClick={() => setEdit(p)}>Edit</Button> },
            ]} />
          </Card>
        )}
        {tab === 'fuel' && (
          <div className="grid gap-4 xl:grid-cols-3">
            <Card className="xl:col-span-2" title="Mileage check (last 30 days)" subtitle="Odometer kilometres ÷ litres logged, against each truck's expected mileage. A big shortfall usually means diesel pilferage, a leak, or a truck that needs servicing." padded={false}>
              {fuel.isLoading ? <Loading /> : (
                <Table rows={fuel.data ?? []} empty={<Empty icon={<Fuel />} title="No fuel logs yet" body="Drivers log fills in the app; at least two fills per truck are needed." />} columns={[
                  { key: 'r', header: 'Truck', render: (r: Any) => r.regNo },
                  { key: 'f', header: 'Fills', align: 'right', render: (r: Any) => r.fills },
                  { key: 'l', header: 'Litres', align: 'right', render: (r: Any) => r.litres.toLocaleString('en-IN') },
                  { key: 'k', header: 'Km', align: 'right', render: (r: Any) => r.kmSpan.toLocaleString('en-IN') },
                  { key: 'a', header: 'km/L', align: 'right', render: (r: Any) => <span>{r.achievedKmpl ?? '—'} <span className="text-xs text-ink-3">vs {r.benchmarkKmpl}</span></span> },
                  { key: 'x', header: 'Excess diesel', align: 'right', render: (r: Any) => (r.excessLitres > 0 ? `${r.excessLitres} L` : '—') },
                  { key: 's', header: 'Check', render: (r: Any) => <Badge tone={r.flag === 'CHECK_PILFERAGE_OR_LEAK' ? 'bad' : r.flag === 'WATCH' ? 'warn' : r.flag === 'OK' ? 'good' : 'neutral'}>{r.flag === 'CHECK_PILFERAGE_OR_LEAK' ? `${r.deviationPct}% — investigate` : r.flag === 'WATCH' ? `${r.deviationPct}% — watch` : titleCase(r.flag)}</Badge> },
                ]} />
              )}
            </Card>
            <Card title="Diesel price by state" subtitle="Fill up in cheaper states on the way — the refuel planner on each trip uses these." padded={false}>
              <ul className="divide-y divide-line">
                {(prices.data ?? []).map((p) => <li key={p.state} className="flex items-center justify-between px-4 py-2 text-sm"><span className="font-medium">{p.state}</span><span className="text-right"><span className="tabular">{money(p.perLitreMinor)}</span><span className="block text-[11px] text-ink-3">as of {p.asOf}</span></span></li>)}
                {!prices.data?.length && <li className="px-4 py-6 text-center text-sm text-ink-3">No prices on file</li>}
              </ul>
              <p className="border-t border-line px-4 py-2 text-[11px] text-ink-3">Indicative prices from public fuel-price pages; FleetMatch operations keep them current.</p>
            </Card>
          </div>
        )}
      </div>
      <CostModal item={edit} onClose={() => setEdit(null)} />
    </Page>
  );
}

function CostModal({ item, onClose }: { item: Any | null; onClose: () => void }) {
  const [f, setF] = useState<Any>({});
  const p = item?.profile ?? {};
  const cur: Any = { emi: p.emiMinorMonth / 100, ins: p.insuranceMinorYear / 100, permit: p.permitTaxMinorYear / 100, salary: p.driverSalaryMinorMonth / 100, maint: p.maintenancePerKmMinor / 100, tyre: p.tyrePerKmMinor / 100, kmpl: p.mileageKmpl, diesel: p.dieselPerLitreMinor / 100, target: p.targetKmMonth, ...f };
  const save = useAction(() => api.put(`/api/v1/fleet/vehicles/${item!.vehicleId}/costs`, {
    emiMinorMonth: Math.round(Number(cur.emi) * 100), insuranceMinorYear: Math.round(Number(cur.ins) * 100), permitTaxMinorYear: Math.round(Number(cur.permit) * 100), driverSalaryMinorMonth: Math.round(Number(cur.salary) * 100),
    maintenancePerKmMinor: Math.round(Number(cur.maint) * 100), tyrePerKmMinor: Math.round(Number(cur.tyre) * 100), mileageKmpl: Number(cur.kmpl), dieselPerLitreMinor: Math.round(Number(cur.diesel) * 100), targetKmMonth: Math.round(Number(cur.target)),
  }), { success: 'Cost profile saved — profits recalculated', invalidate: [['economics']], onSuccess: () => { setF({}); onClose(); } });
  const field = (k: string, label: string, hint?: string) => <Field label={label} hint={hint}><Input inputMode="decimal" value={cur[k] ?? ''} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></Field>;
  return (
    <Modal open={!!item} onClose={() => { setF({}); onClose(); }} wide title={`Cost profile · ${item?.regNo ?? ''}`} footer={<Button onClick={() => save.mutate(undefined)} loading={save.isPending}>Save</Button>}>
      <div className="grid gap-3 sm:grid-cols-3">
        {field('emi', 'EMI per month (₹)', '0 if the truck is paid off')}
        {field('ins', 'Insurance per year (₹)')}
        {field('permit', 'Permit + road tax per year (₹)')}
        {field('salary', 'Driver salary per month (₹)', 'Trip bata is taken from trips')}
        {field('maint', 'Maintenance per km (₹)')}
        {field('tyre', 'Tyres per km (₹)')}
        {field('kmpl', 'Mileage (km per litre, loaded)')}
        {field('diesel', 'Diesel price you pay (₹/L)')}
        {field('target', 'Km you plan to run per month')}
      </div>
    </Modal>
  );
}
