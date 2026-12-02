import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, BadgeIndianRupee, Calculator, CreditCard, ShieldAlert, Tag, Wallet } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction } from '../../lib/hooks';
import { ago, dateTime, money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Empty, Field, Grid, Input, Loading, Modal, Page, Select, Stat, Table, Tabs, Textarea } from '../../components/ui';
import { HBars } from '../../components/charts';
import { MapView } from '../../components/map';

type Any = Record<string, any>;

const FLAG_LABEL: Record<string, string> = {
  CLASS_MISMATCH: 'Wrong vehicle class',
  DUPLICATE_CHARGE: 'Double charge',
  VEHICLE_ELSEWHERE: 'Truck was elsewhere',
  RETURN_DISCOUNT_MISSED: 'Return discount missed',
  OFF_TRIP: 'No trip at the time',
};
const STATUS_TONE: Record<string, 'good' | 'warn' | 'bad' | 'neutral'> = { ACTIVE: 'good', LOW_BALANCE: 'warn', BLACKLISTED: 'bad', HOTLISTED: 'bad', CLOSED: 'neutral' };

export default function Tolls() {
  const { can } = useAuth();
  const [tab, setTab] = useState('tags');
  const [recharge, setRecharge] = useState<Any | null>(null);
  const [dispute, setDispute] = useState<Any | null>(null);
  const [link, setLink] = useState<Any | null>(null);
  const q = useQuery({ queryKey: ['tolls'], queryFn: () => api.get<Any>('/api/v1/tolls'), refetchInterval: 60_000 });
  const plazas = useQuery({ queryKey: ['toll-plazas'], queryFn: () => api.get<Any[]>('/api/v1/tolls/plazas'), staleTime: Infinity, enabled: tab === 'plan' });
  if (q.isLoading) return <Loading />;
  const d = q.data!;
  const manage = can('fleet:manage') || can('finance:manage');
  const blacklisted = (d.accounts as Any[]).filter((a) => a.status === 'BLACKLISTED' || a.status === 'HOTLISTED');
  const low = (d.accounts as Any[]).filter((a) => a.status === 'LOW_BALANCE');
  const flagged = (d.txns as Any[]).filter((t) => t.flags.length && t.status === 'POSTED');
  return (
    <Page title="FASTag & tolls" subtitle="Every tag, every plaza debit, and the anomalies worth money back: wrong class, double charges and debits while the truck was somewhere else.">
      {blacklisted.length > 0 && <div className="mb-3"><Callout tone="bad" icon={<ShieldAlert size={18} />} title={`${blacklisted.length} tag(s) blacklisted`}>{blacklisted.map((a) => a.registration_no).join(', ')} — these trucks pay double toll in cash until the issuer reactivates the tag (usually a KYC update).</Callout></div>}
      {low.length > 0 && <div className="mb-3"><Callout tone="warn" title={`${low.length} tag(s) low on balance`}>{low.map((a) => `${a.registration_no} (${money(a.balance_minor)})`).join(', ')}</Callout></div>}
      <Grid cols={4}>
        <Stat label="Toll spend this month" value={money(d.stats.spend_month, { compact: true })} icon={<BadgeIndianRupee size={16} />} />
        <Stat label="Anomalies to review" value={d.stats.anomalies_open} icon={<AlertTriangle size={16} />} tone={d.stats.anomalies_open ? 'warn' : 'good'} />
        <Stat label="Under dispute" value={money(d.stats.under_dispute, { compact: true })} icon={<CreditCard size={16} />} />
        <Stat label="Recovered via chargeback" value={money(d.stats.recovered, { compact: true })} icon={<Wallet size={16} />} tone="good" />
      </Grid>
      <div className="mt-4">
        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'tags', label: 'Tags', count: d.accounts.length }, { value: 'anomalies', label: 'Anomalies', count: flagged.length }, { value: 'txns', label: 'All debits' }, { value: 'trips', label: 'Cost per trip' }, { value: 'plan', label: 'Toll planner' }]} />
        {tab === 'tags' && (
          <Card padded={false} title="FASTag wallets" subtitle="Low-balance alerts and optional auto top-up per truck">
            <Table rows={d.accounts} empty={<Empty icon={<Tag />} title="No FASTags linked yet" />} columns={[
              { key: 'v', header: 'Truck', render: (a: Any) => <div><div className="font-medium">{a.registration_no}</div><div className="text-xs text-ink-3">{titleCase(a.vehicle_class)} · {titleCase(a.tag_category)}</div></div> },
              { key: 'i', header: 'Issuer · tag', render: (a: Any) => <div className="text-xs"><div>{a.issuer}</div><div className="font-mono text-ink-3">{a.tag_id.slice(0, 6)}…{a.tag_id.slice(-4)}</div></div> },
              { key: 's', header: 'Status', render: (a: Any) => <Badge tone={STATUS_TONE[a.status] ?? 'neutral'}>{titleCase(a.status)}</Badge> },
              { key: 'b', header: 'Balance', align: 'right', render: (a: Any) => <span className={Number(a.balance_minor) < Number(a.low_balance_minor) ? 'font-medium text-amber-700' : ''}>{money(a.balance_minor)}</span> },
              { key: 'm', header: 'Spend (month)', align: 'right', render: (a: Any) => money(a.spend_month) },
              { key: 'ar', header: 'Auto top-up', render: (a: Any) => (a.auto_recharge_minor ? money(a.auto_recharge_minor) : <span className="text-ink-3">off</span>) },
              { key: 'a', header: '', align: 'right', render: (a: Any) => manage && <Button size="sm" variant="secondary" disabled={a.status === 'BLACKLISTED' || a.status === 'HOTLISTED'} onClick={() => setRecharge(a)}>Recharge</Button> },
            ]} />
            {(d.unlinked as Any[]).length > 0 && (
              <div className="border-t border-line px-4 py-3">
                <div className="mb-2 text-xs font-semibold uppercase tracking-wide text-ink-3">Trucks without a FASTag</div>
                <div className="flex flex-wrap gap-2">{(d.unlinked as Any[]).map((v) => <Button key={v.id} size="sm" variant="ghost" onClick={() => setLink(v)} disabled={!can('fleet:manage')}>+ {v.registration_no}</Button>)}</div>
              </div>
            )}
          </Card>
        )}
        {tab === 'anomalies' && (
          <Card padded={false} subtitle="Raise a chargeback with the issuer bank. Accepted disputes are refunded to the tag.">
            <TxnTable rows={flagged} onDispute={manage ? setDispute : undefined} empty="No anomalies — every debit matches the truck, its class and its route." />
          </Card>
        )}
        {tab === 'txns' && <Card padded={false}><TxnTable rows={d.txns} onDispute={manage ? setDispute : undefined} empty="No toll debits yet" /></Card>}
        {tab === 'trips' && (
          <div className="grid gap-4 xl:grid-cols-2">
            <Card title="Toll cost per trip (latest 30)">
              <HBars format={(v) => money(v)} data={(d.byTrip as Any[]).slice(0, 12).map((t) => ({ label: t.ref, value: Number(t.amount), hint: `${t.plazas} plazas` }))} />
            </Card>
            <Card title="Recharges" padded={false}>
              <Table rows={d.recharges} dense empty={<Empty title="No recharges yet" />} columns={[{ key: 'v', header: 'Truck', render: (r: Any) => r.registration_no }, { key: 'a', header: 'Amount', align: 'right', render: (r: Any) => money(r.amount_minor) }, { key: 's', header: 'Status', render: (r: Any) => <Badge tone={r.status === 'SUCCESS' ? 'good' : 'bad'}>{r.status.toLowerCase()}{r.auto ? ' · auto' : ''}</Badge> }, { key: 'w', header: 'When', render: (r: Any) => ago(r.created_at) }]} />
            </Card>
          </div>
        )}
        {tab === 'plan' && <TollPlanner plazas={plazas.data ?? []} />}
      </div>
      <RechargeModal account={recharge} onClose={() => setRecharge(null)} />
      <DisputeModal txn={dispute} onClose={() => setDispute(null)} />
      <LinkModal vehicle={link} onClose={() => setLink(null)} />
    </Page>
  );
}

function TxnTable({ rows, onDispute, empty }: { rows: Any[]; onDispute?: (t: Any) => void; empty: string }) {
  return (
    <Table rows={rows} empty={<Empty title={empty} />} columns={[
      { key: 'w', header: 'When', render: (t: Any) => dateTime(t.txn_at) },
      { key: 'p', header: 'Plaza', render: (t: Any) => <div><div className="font-medium">{t.plaza_name}</div><div className="text-xs text-ink-3">{t.highway}</div></div> },
      { key: 'v', header: 'Truck', render: (t: Any) => <div><div>{t.registration_no}</div>{t.trip_ref && <div className="text-xs text-ink-3">{t.trip_ref}</div>}</div> },
      { key: 'c', header: 'Class', render: (t: Any) => <span className={t.charged_category !== t.vehicle_category ? 'font-medium text-critical' : 'text-xs'}>{titleCase(t.charged_category)}</span> },
      { key: 'a', header: 'Amount', align: 'right', render: (t: Any) => money(t.amount_minor) },
      { key: 'f', header: 'Flags', render: (t: Any) => (t.flags.length ? <span className="flex flex-wrap gap-1">{t.flags.map((f: string) => <Badge key={f} tone="warn">{FLAG_LABEL[f] ?? f}</Badge>)}</span> : '—') },
      { key: 's', header: 'Status', render: (t: Any) => <Badge tone={t.status === 'REFUNDED' ? 'good' : t.status === 'DISPUTED' ? 'info' : t.status === 'REJECTED' ? 'bad' : 'neutral'}>{t.status.toLowerCase()}{t.dispute_ref ? ` · ${t.dispute_ref}` : ''}</Badge> },
      { key: 'x', header: '', align: 'right', render: (t: Any) => onDispute && t.status === 'POSTED' && <Button size="sm" variant={t.flags.length ? 'secondary' : 'ghost'} onClick={() => onDispute(t)}>Dispute</Button> },
    ]} />
  );
}

function RechargeModal({ account, onClose }: { account: Any | null; onClose: () => void }) {
  const [amount, setAmount] = useState('2000');
  const [auto, setAuto] = useState('');
  const r = useAction(() => api.post<Any>(`/api/v1/tolls/accounts/${account!.id}/recharge`, { amountMinor: Math.round(Number(amount) * 100) }), { success: (x: Any) => `Recharged · new balance ${money(x.balanceMinor)}`, invalidate: [['tolls']], onSuccess: onClose });
  const a = useAction(() => api.patch(`/api/v1/tolls/accounts/${account!.id}`, { autoRechargeMinor: auto ? Math.round(Number(auto) * 100) : null }), { success: 'Auto top-up updated', invalidate: [['tolls']] });
  return (
    <Modal open={!!account} onClose={onClose} title={`Recharge ${account?.registration_no ?? ''}`} footer={<Button onClick={() => r.mutate(undefined)} disabled={!(Number(amount) >= 100)} loading={r.isPending}>Recharge {money(Math.round(Number(amount) * 100))}</Button>}>
      <p className="mb-3 text-sm text-ink-2">Current balance {money(account?.balance_minor)} with {account?.issuer}. Top-ups go to the issuer bank wallet linked to the tag.</p>
      <div className="mb-3 flex flex-wrap gap-2">{[1000, 2000, 5000, 10000].map((v) => <Button key={v} size="sm" variant={String(v) === amount ? 'primary' : 'secondary'} onClick={() => setAmount(String(v))}>₹{v.toLocaleString('en-IN')}</Button>)}</div>
      <Field label="Amount (₹)"><Input inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value.replace(/\D/g, ''))} /></Field>
      <div className="mt-4 flex items-end gap-2">
        <Field label="Auto top-up when low (₹, blank = off)" className="flex-1"><Input inputMode="numeric" value={auto} placeholder={account?.auto_recharge_minor ? String(account.auto_recharge_minor / 100) : 'off'} onChange={(e) => setAuto(e.target.value.replace(/\D/g, ''))} /></Field>
        <Button variant="secondary" onClick={() => a.mutate(undefined)} loading={a.isPending}>Save</Button>
      </div>
    </Modal>
  );
}

function DisputeModal({ txn, onClose }: { txn: Any | null; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const r = useAction(() => api.post<Any>(`/api/v1/tolls/transactions/${txn!.id}/dispute`, { reason }), { success: (x: Any) => `Dispute ${x.disputeRef} raised with the issuer bank`, invalidate: [['tolls']], onSuccess: () => { setReason(''); onClose(); } });
  const suggested = txn?.flags?.map((f: string) => FLAG_LABEL[f] ?? f).join('; ') ?? '';
  return (
    <Modal open={!!txn} onClose={onClose} title={`Dispute ${txn?.plaza_name ?? ''} debit`} footer={<Button onClick={() => r.mutate(undefined)} disabled={(reason || suggested).length < 5} loading={r.isPending}>Raise chargeback</Button>}>
      <p className="mb-3 text-sm text-ink-2">{money(txn?.amount_minor)} on {dateTime(txn?.txn_at)} · {txn?.registration_no}. The issuer checks plaza camera and reader logs; accepted disputes are refunded to the tag.</p>
      <Field label="Reason"><Textarea rows={3} value={reason} placeholder={suggested} onChange={(e) => setReason(e.target.value)} /></Field>
      {!reason && suggested && <Button className="mt-2" size="sm" variant="ghost" onClick={() => setReason(suggested)}>Use: {suggested}</Button>}
    </Modal>
  );
}

function LinkModal({ vehicle, onClose }: { vehicle: Any | null; onClose: () => void }) {
  const [f, setF] = useState({ issuer: 'ICICI Bank', tagId: '', balance: '' });
  const r = useAction(() => api.post<Any>('/api/v1/tolls/accounts', { vehicleId: vehicle!.id, issuer: f.issuer, tagId: f.tagId, balanceMinor: f.balance ? Math.round(Number(f.balance) * 100) : undefined }), { success: (x: Any) => `FASTag linked · ${titleCase(x.status)} · ${titleCase(x.category)}`, invalidate: [['tolls']], onSuccess: () => { setF({ issuer: 'ICICI Bank', tagId: '', balance: '' }); onClose(); } });
  return (
    <Modal open={!!vehicle} onClose={onClose} title={`Link FASTag · ${vehicle?.registration_no ?? ''}`} footer={<Button onClick={() => r.mutate(undefined)} disabled={f.tagId.length < 16} loading={r.isPending}>Link tag</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Issuer bank"><Select value={f.issuer} onChange={(e) => setF({ ...f, issuer: e.target.value })}>{['ICICI Bank', 'HDFC Bank', 'IDFC FIRST Bank', 'Axis Bank', 'State Bank of India', 'Kotak Mahindra Bank', 'Paytm Payments Bank'].map((i) => <option key={i}>{i}</option>)}</Select></Field>
        <Field label="Current balance (₹)"><Input inputMode="numeric" value={f.balance} onChange={(e) => setF({ ...f, balance: e.target.value.replace(/\D/g, '') })} /></Field>
        <Field label="Tag ID" hint="16–24 hex characters printed on the sticker" className="sm:col-span-2"><Input className="font-mono uppercase" value={f.tagId} onChange={(e) => setF({ ...f, tagId: e.target.value.replace(/[^0-9a-fA-F]/g, '').toUpperCase() })} maxLength={24} /></Field>
      </div>
    </Modal>
  );
}

function TollPlanner({ plazas }: { plazas: Any[] }) {
  const ref = useQuery({ queryKey: ['reference'], queryFn: () => api.get<Any>('/api/v1/reference'), staleTime: Infinity });
  const places = useQuery({ queryKey: ['places-all'], queryFn: () => api.get<Any[]>('/api/v1/places?limit=200'), staleTime: Infinity });
  const [f, setF] = useState({ originCode: 'MAA', destCode: 'BLR', vehicleClass: 'MCV_22FT' });
  const est = useAction(() => api.post<Any>('/api/v1/tolls/estimate', f));
  const r = est.data;
  const sorted = [...(places.data ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  return (
    <div className="grid gap-4 xl:grid-cols-3">
      <Card title="Estimate tolls for a lane" subtitle="Plazas on the corridor × your vehicle's fee category">
        <div className="space-y-3">
          <Field label="From"><Select value={f.originCode} onChange={(e) => setF({ ...f, originCode: e.target.value })}>{sorted.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</Select></Field>
          <Field label="To"><Select value={f.destCode} onChange={(e) => setF({ ...f, destCode: e.target.value })}>{sorted.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</Select></Field>
          <Field label="Vehicle"><Select value={f.vehicleClass} onChange={(e) => setF({ ...f, vehicleClass: e.target.value })}>{(ref.data?.vehicleClasses ?? []).map((v: Any) => <option key={v.code} value={v.code}>{v.label}</option>)}</Select></Field>
          <Button className="w-full" icon={<Calculator size={15} />} onClick={() => est.mutate(undefined)} loading={est.isPending}>Estimate</Button>
        </div>
        {r && (
          <div className="mt-4 rounded-xl bg-slate-50 p-4">
            <div className="text-xs text-ink-3">{r.vehicleClass} · {titleCase(r.category)}</div>
            <div className="text-2xl font-semibold tabular">{money(r.totalMinor + r.delhiEccMinor)}</div>
            <ul className="mt-2 space-y-1 text-sm">
              {(r.plazas as Any[]).map((p) => <li key={p.code} className="flex justify-between"><span>{p.name} <span className="text-xs text-ink-3">{p.highway} · km {p.kmFromOrigin}</span></span><span className="tabular">{money(p.amountMinor)}</span></li>)}
              {r.delhiEccMinor > 0 && <li className="flex justify-between font-medium"><span>Delhi environment compensation charge</span><span className="tabular">{money(r.delhiEccMinor)}</span></li>}
              {!r.plazas.length && <li className="text-ink-3">No plazas from the master on this corridor.</li>}
            </ul>
            <p className="mt-2 text-[11px] text-ink-3">{r.method}</p>
          </div>
        )}
      </Card>
      <div className="xl:col-span-2">
        <MapView height={460} markers={plazas.map((p) => ({ id: p.code, lat: p.lat, lon: p.lon, kind: 'pin' as const, color: '#7c3aed', label: `${p.name} (${p.highway}) · truck ${money(p.rates.BUS_TRUCK)} · 3-axle ${money(p.rates.THREE_AXLE)} · HCM ${money(p.rates.HCM)}` }))} />
      </div>
    </div>
  );
}
