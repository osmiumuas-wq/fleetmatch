// One RFQ. Shipper: every bid per lane ranked by price, reliability and capacity, against the market benchmark,
// then award. Carrier: bid per lane against the benchmark and see your live price rank (never other bids).

import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Award, Info, Lock, Trophy } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction, useBase } from '../../lib/hooks';
import { dateOnly, dateTime, km, money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, ErrorState, Input, Loading, Page, Table, cx } from '../../components/ui';
import { RFQ_TONE } from './Rfqs';

type Any = Record<string, any>;

export default function RfqDetail() {
  const { id } = useParams();
  const base = useBase();
  const q = useQuery({ queryKey: ['rfq', id], queryFn: () => api.get<Any>(`/api/v1/rfqs/${id}`), refetchInterval: 30_000 });
  if (q.isLoading) return <Loading />;
  if (q.error) return <Page title="RFQ"><ErrorState error={q.error} retry={() => q.refetch()} /></Page>;
  const r = q.data!;
  return (
    <Page
      back={<Link to={`${base}/rfqs`} className="mb-3 inline-flex items-center gap-1 text-sm text-ink-3 hover:text-ink"><ArrowLeft size={15} /> All RFQs</Link>}
      title={<span className="flex flex-wrap items-center gap-2">{r.title} <Badge tone={RFQ_TONE[r.status] ?? 'neutral'}>{r.status.toLowerCase()}</Badge></span>}
      subtitle={`${r.ref}${r.owner ? '' : ` · ${r.shipper}`} · contract ${dateOnly(r.validFrom)} – ${dateOnly(r.validTo)} · payment ${r.paymentTermsDays} days · bidding ${r.status === 'OPEN' ? 'closes' : 'closed'} ${dateTime(r.closesAt)}`}
      actions={r.owner && <OwnerActions r={r} />}
    >
      {r.notes && <div className="mb-4"><Callout tone="info" icon={<Info size={18} />} title="Shipper's notes">{r.notes}</Callout></div>}
      {r.owner ? <ShipperView r={r} /> : <CarrierView r={r} />}
    </Page>
  );
}

function OwnerActions({ r }: { r: Any }) {
  const close = useAction((cancel: boolean) => api.post(`/api/v1/rfqs/${r.id}/close`, { cancel }), { success: 'Bidding closed', invalidate: [['rfq', r.id], ['rfqs']] });
  if (r.status !== 'OPEN') return null;
  return (
    <div className="flex gap-2">
      <Button variant="ghost" onClick={() => close.mutate(true)}>Cancel RFQ</Button>
      <Button variant="secondary" icon={<Lock size={15} />} loading={close.isPending} onClick={() => close.mutate(false)}>Close bidding now</Button>
    </div>
  );
}

function ShipperView({ r }: { r: Any }) {
  // Default pick: the top-scored bid on each lane.
  const [pick, setPick] = useState<Record<string, string>>(() => Object.fromEntries((r.lanes as Any[]).filter((l) => l.bids.length).map((l) => [l.id, l.bids[0].carrierOrgId])));
  const award = useAction(() => api.post<Any>(`/api/v1/rfqs/${r.id}/award`, { awards: Object.entries(pick).map(([laneId, carrierOrgId]) => ({ laneId, carrierOrgId })) }), { success: (x) => `Awarded — ${x.contracts.length} rate contract(s) created`, invalidate: [['rfq', r.id], ['rfqs'], ['contracts']] });
  const canAward = r.status === 'CLOSED' && Object.keys(pick).length > 0;
  const monthly = (r.lanes as Any[]).reduce((s, l) => { const b = l.bids.find((x: Any) => x.carrierOrgId === pick[l.id]); return s + (b ? b.rateMinor * l.loadsPerMonth : 0); }, 0);
  const benchMonthly = (r.lanes as Any[]).reduce((s, l) => s + (pick[l.id] ? l.benchmark.medianMinor * l.loadsPerMonth : 0), 0);
  return (
    <div className="space-y-4">
      {r.status === 'OPEN' && <Callout tone="info" title="Bidding is open">Bids update live. Close bidding (or wait for the deadline) to award.</Callout>}
      {r.status === 'CLOSED' && (
        <Card className="fm-pop">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="text-sm text-ink-3">Your selection · monthly freight at the planned volumes</div>
              <div className="text-2xl font-bold tabular">{money(monthly)}</div>
              {benchMonthly > 0 && <div className={cx('text-sm', monthly <= benchMonthly ? 'text-green-700' : 'text-amber-700')}>{monthly <= benchMonthly ? `${money(benchMonthly - monthly)} below` : `${money(monthly - benchMonthly)} above`} the market median</div>}
            </div>
            <Button icon={<Award size={16} />} loading={award.isPending} disabled={!canAward} onClick={() => award.mutate(undefined)}>Award {Object.keys(pick).length} lane(s)</Button>
          </div>
        </Card>
      )}
      {(r.lanes as Any[]).map((l) => (
        <Card key={l.id} title={`${l.origin} → ${l.dest}`} subtitle={`${titleCase(l.vehicleClass)} · ${km(l.km)} · ${l.loadsPerMonth} loads/month · market ${money(l.benchmark.lowMinor)}–${money(l.benchmark.highMinor)} (median ${money(l.benchmark.medianMinor)})${l.targetRateMinor ? ` · your target ${money(l.targetRateMinor)}` : ''}`} padded={false} action={l.awardedCarrierOrgId && <Badge tone="good" icon={<Trophy size={12} />}>awarded {money(l.awardedRateMinor)}</Badge>}>
          {!l.bids.length ? <div className="p-4 text-sm text-ink-3">No bids yet.</div> : (
            <Table rows={l.bids as Any[]} columns={[
              ...(r.status === 'CLOSED' ? [{ key: 'pick', header: '', render: (b: Any) => <input type="radio" name={`lane-${l.id}`} aria-label={`Award ${l.origin} to ${l.dest} to ${b.carrier}`} checked={pick[l.id] === b.carrierOrgId} onChange={() => setPick({ ...pick, [l.id]: b.carrierOrgId })} /> }] : []),
              { key: 'c', header: 'Carrier', render: (b) => <span className="font-medium">{b.carrier}{b.status === 'AWARDED' && <Badge tone="good" className="ml-2">won</Badge>}</span> },
              { key: 'r', header: 'Rate / load', align: 'right', render: (b) => <span className="tabular">{money(b.rateMinor)}{b.priceRank === 1 && <Badge tone="brand" className="ml-1">lowest</Badge>}</span> },
              { key: 'v', header: 'vs market', align: 'right', render: (b) => <span className={cx('tabular', b.vsBenchmarkPct > 5 ? 'text-amber-700' : b.vsBenchmarkPct < -10 ? 'text-amber-700' : 'text-ink-2')} title={b.vsBenchmarkPct < -10 ? 'Well below market — check the carrier can sustain it' : undefined}>{b.vsBenchmarkPct > 0 ? '+' : ''}{b.vsBenchmarkPct}%</span> },
              { key: 'cap', header: 'Capacity', align: 'right', render: (b) => <span className={cx(b.capacityPerMonth < l.loadsPerMonth && 'text-amber-700')}>{b.capacityPerMonth}/mo</span> },
              { key: 't', header: 'Trust', align: 'right', render: (b) => b.trustScore ?? '—' },
              { key: 'o', header: 'On time', align: 'right', render: (b) => (b.onTimePct === null ? <span className="text-ink-3">new</span> : `${b.onTimePct}% of ${b.delivered}`) },
              { key: 's', header: 'Score', align: 'right', render: (b) => <span className="font-semibold tabular">{b.score}</span> },
            ]} />
          )}
        </Card>
      ))}
      <p className="text-xs text-ink-3">Score = 60% price (lowest bid = 100), 25% reliability (trust score and on-time record), 15% capacity against your monthly volume. You can award any bid, not only the top score.</p>
    </div>
  );
}

function CarrierView({ r }: { r: Any }) {
  const open = r.status === 'OPEN';
  const [draft, setDraft] = useState<Record<string, { rate: string; cap: string }>>(() => Object.fromEntries((r.lanes as Any[]).map((l) => [l.id, { rate: l.mine ? String(Math.round(l.mine.rateMinor / 100)) : '', cap: l.mine ? String(l.mine.capacityPerMonth) : String(l.loadsPerMonth) }])));
  const changed = (r.lanes as Any[]).filter((l) => draft[l.id]!.rate && (!l.mine || Number(draft[l.id]!.rate) * 100 !== l.mine.rateMinor || Number(draft[l.id]!.cap) !== l.mine.capacityPerMonth));
  const submit = useAction(() => api.put(`/api/v1/rfqs/${r.id}/bids`, { bids: changed.map((l) => ({ laneId: l.id, rateMinor: Math.round(Number(draft[l.id]!.rate) * 100), capacityPerMonth: Math.max(1, Number(draft[l.id]!.cap) || 1) })) }), { success: 'Bids saved', invalidate: [['rfq', r.id], ['rfqs']] });
  return (
    <div className="space-y-4">
      {!open && <Callout tone={(r.lanes as Any[]).some((l) => l.awardedCarrierOrgId === 'OTHER' || (l.mine && l.mine.status === 'NOT_AWARDED')) && !(r.lanes as Any[]).some((l) => l.mine?.status === 'AWARDED') ? 'info' : 'good'} title={r.status === 'AWARDED' ? 'Awarded' : 'Bidding closed'}>{r.status === 'AWARDED' ? 'Lanes you won are now rate contracts; their loads come to you first on the load board.' : 'The shipper is reviewing bids.'}</Callout>}
      <Card padded={false}>
        <Table rows={r.lanes as Any[]} columns={[
          { key: 'l', header: 'Lane', render: (l) => <div><div className="font-medium">{l.origin} → {l.dest}</div><div className="text-xs text-ink-3">{titleCase(l.vehicleClass)} · {km(l.km)} · {l.loadsPerMonth} loads/month</div></div> },
          { key: 'm', header: 'Market rate', render: (l) => <div className="text-xs"><div className="tabular">{money(l.benchmark.lowMinor)} – {money(l.benchmark.highMinor)}</div><div className="text-ink-3">median {money(l.benchmark.medianMinor)}</div></div> },
          { key: 'r', header: 'Your rate / load (₹)', render: (l) => (open ? <Input className="w-32" inputMode="numeric" aria-label={`Rate for ${l.origin} to ${l.dest}`} value={draft[l.id]!.rate} onChange={(e) => setDraft({ ...draft, [l.id]: { ...draft[l.id]!, rate: e.target.value.replace(/\D/g, '') } })} placeholder={String(Math.round(l.benchmark.medianMinor / 100))} /> : l.mine ? money(l.mine.rateMinor) : '—') },
          { key: 'c', header: 'Trucks/month', render: (l) => (open ? <Input className="w-20" inputMode="numeric" aria-label={`Capacity for ${l.origin} to ${l.dest}`} value={draft[l.id]!.cap} onChange={(e) => setDraft({ ...draft, [l.id]: { ...draft[l.id]!, cap: e.target.value.replace(/\D/g, '') } })} /> : l.mine?.capacityPerMonth ?? '—') },
          { key: 'k', header: 'Your price rank', render: (l) => (l.mine ? (l.mine.status === 'AWARDED' ? <Badge tone="good" icon={<Trophy size={12} />}>won</Badge> : l.mine.status === 'NOT_AWARDED' ? <Badge>not awarded</Badge> : <Badge tone={l.mine.rank === 1 ? 'good' : 'neutral'}>{l.mine.rank} of {l.mine.of}</Badge>) : <span className="text-xs text-ink-3">{l.bidders} bid(s)</span>) },
        ]} />
      </Card>
      {open && (
        <div className="flex items-center justify-end gap-3">
          <span className="text-xs text-ink-3">Price is not everything: the shipper also weighs your on-time record and capacity.</span>
          <Button loading={submit.isPending} disabled={!changed.length} onClick={() => submit.mutate(undefined)}>Submit {changed.length || ''} bid{changed.length === 1 ? '' : 's'}</Button>
        </div>
      )}
    </div>
  );
}
