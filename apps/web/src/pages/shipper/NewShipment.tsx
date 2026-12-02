import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { CARGO_TYPES, PLACES, VEHICLE_CLASSES, suggestVehicleClass, vehicleClass } from '@fleetmatch/shared';
import { ArrowRight, Leaf, Lock, ShieldCheck, Sparkles, TrendingUp } from 'lucide-react';
import { api, errorMessage } from '../../lib/api';
import { duration, km, money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Field, Input, Page, Select, Textarea, useToast } from '../../components/ui';
import { MapView } from '../../components/map';

type Any = Record<string, any>;
const pad = (n: number) => String(n).padStart(2, '0');
const local = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;

export default function NewShipment() {
  const nav = useNavigate();
  const toast = useToast();
  const now = new Date();
  const [f, setF] = useState({
    origin: 'TUP', destination: 'MAA', pickupFrom: local(new Date(now.getTime() + 6 * 3600_000)), pickupTo: local(new Date(now.getTime() + 12 * 3600_000)),
    vehicleClass: 'MCV_22FT', bodyType: '', weightKg: 8000, packages: 200, cargoType: 'TEXTILES', commodity: 'Cotton garments', hsnCode: '6109', cargoValue: 1200000,
    settlementTrack: 'PA_ESCROW', insuranceOpted: false, tenderMode: 'FIXED', trucks: 1, consigneeName: '', consigneePhone: '', consigneeGstin: '', tempMinC: -18, tempMaxC: -12, instructions: '',
  });
  const [quote, setQuote] = useState<Any | null>(null);
  const [qErr, setQErr] = useState<string | null>(null);
  const [quoting, setQuoting] = useState(false);
  const [booking, setBooking] = useState(false);
  const set = (k: keyof typeof f, v: unknown) => setF((x) => ({ ...x, [k]: v }));
  const cls = vehicleClass(f.vehicleClass);
  const body = f.bodyType || cls.bodies[0]!;
  const suggestion = useMemo(() => suggestVehicleClass(Number(f.weightKg), body === 'REEFER' ? 'REEFER' : 'CLOSED'), [f.weightKg, body]);

  const payload = () => ({
    origin: { placeCode: f.origin },
    destination: { placeCode: f.destination },
    pickupFrom: new Date(f.pickupFrom).toISOString(),
    pickupTo: new Date(f.pickupTo).toISOString(),
    vehicleClass: f.vehicleClass,
    bodyType: body,
    weightKg: Number(f.weightKg),
    packages: Number(f.packages) || undefined,
    cargoType: f.cargoType,
    commodity: f.commodity || undefined,
    hsnCode: f.hsnCode || undefined,
    cargoValueMinor: Math.round(Number(f.cargoValue) * 100),
    settlementTrack: f.settlementTrack,
    insuranceOpted: f.insuranceOpted,
    tenderMode: f.tenderMode,
    trucks: Number(f.trucks),
    specialInstructions: f.instructions || undefined,
    ...(body === 'REEFER' ? { tempMinC: Number(f.tempMinC), tempMaxC: Number(f.tempMaxC) } : {}),
    consignee: f.consigneeName ? { name: f.consigneeName, phone: f.consigneePhone || undefined, gstin: f.consigneeGstin || undefined } : undefined,
  });

  // Live re-quote as inputs change (debounced).
  useEffect(() => {
    if (f.origin === f.destination) return;
    setQuoting(true);
    const h = setTimeout(async () => {
      try {
        setQuote(await api.post('/api/v1/quotes', payload()));
        setQErr(null);
      } catch (e) {
        setQuote(null);
        setQErr(errorMessage(e));
      } finally {
        setQuoting(false);
      }
    }, 450);
    return () => clearTimeout(h);
  }, [f.origin, f.destination, f.vehicleClass, f.bodyType, f.weightKg, f.cargoType, f.cargoValue, f.settlementTrack, f.insuranceOpted, f.pickupFrom]); // eslint-disable-line react-hooks/exhaustive-deps

  async function book() {
    setBooking(true);
    try {
      const r = await api.post<{ ids: string[] }>('/api/v1/shipments', { ...payload(), quoteId: quote?.quoteId });
      toast.success(`${r.ids.length > 1 ? `${r.ids.length} trucks` : 'Truck'} booked — carriers are being matched`);
      nav(`/app/shipper/shipments/${r.ids[0]}`);
    } catch (e) {
      toast.error(e);
    } finally {
      setBooking(false);
    }
  }

  const o = PLACES.find((p) => p.code === f.origin)!;
  const d = PLACES.find((p) => p.code === f.destination)!;
  const ewb = Number(f.cargoValue) > 50000;
  return (
    <Page title="Book a truck" subtitle="Live price from the FleetMatch market index — with tax, carbon and a fair-price benchmark, before you commit.">
      <div className="grid gap-4 xl:grid-cols-5">
        <div className="space-y-4 xl:col-span-3">
          <Card title="Route & timing">
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Pickup city"><Select value={f.origin} onChange={(e) => set('origin', e.target.value)}>{PLACES.map((p) => <option key={p.code} value={p.code}>{p.name}, {p.state}</option>)}</Select></Field>
              <Field label="Drop city"><Select value={f.destination} onChange={(e) => set('destination', e.target.value)}>{PLACES.map((p) => <option key={p.code} value={p.code}>{p.name}, {p.state}</option>)}</Select></Field>
              <Field label="Pickup window opens"><Input type="datetime-local" value={f.pickupFrom} onChange={(e) => set('pickupFrom', e.target.value)} /></Field>
              <Field label="Pickup window closes"><Input type="datetime-local" value={f.pickupTo} onChange={(e) => set('pickupTo', e.target.value)} /></Field>
            </div>
          </Card>
          <Card title="Cargo & vehicle">
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Cargo type"><Select value={f.cargoType} onChange={(e) => set('cargoType', e.target.value)}>{CARGO_TYPES.map((c) => <option key={c} value={c}>{titleCase(c)}</option>)}</Select></Field>
              <Field label="Commodity"><Input value={f.commodity} onChange={(e) => set('commodity', e.target.value)} /></Field>
              <Field label="HSN code"><Input value={f.hsnCode} onChange={(e) => set('hsnCode', e.target.value)} inputMode="numeric" /></Field>
              <Field label="Weight (kg)" hint={suggestion && suggestion.code !== f.vehicleClass ? <button type="button" className="text-brand hover:underline" onClick={() => set('vehicleClass', suggestion.code)}>Suggest: {suggestion.label}</button> : undefined}><Input type="number" min={1} value={f.weightKg} onChange={(e) => set('weightKg', e.target.value)} /></Field>
              <Field label="Packages"><Input type="number" min={1} value={f.packages} onChange={(e) => set('packages', e.target.value)} /></Field>
              <Field label="Declared value (₹)" hint={ewb ? 'E-way bill will be generated automatically' : 'No e-way bill needed (≤ ₹50,000)'}><Input type="number" min={0} value={f.cargoValue} onChange={(e) => set('cargoValue', e.target.value)} /></Field>
              <Field label="Vehicle" className="sm:col-span-2"><Select value={f.vehicleClass} onChange={(e) => { set('vehicleClass', e.target.value); set('bodyType', ''); }}>{VEHICLE_CLASSES.map((v) => <option key={v.code} value={v.code}>{v.label}</option>)}</Select></Field>
              <Field label="Body"><Select value={body} onChange={(e) => set('bodyType', e.target.value)}>{cls.bodies.map((b) => <option key={b} value={b}>{titleCase(b)}</option>)}</Select></Field>
              {body === 'REEFER' && <><Field label="Min temp (°C)"><Input type="number" value={f.tempMinC} onChange={(e) => set('tempMinC', e.target.value)} /></Field><Field label="Max temp (°C)"><Input type="number" value={f.tempMaxC} onChange={(e) => set('tempMaxC', e.target.value)} /></Field></>}
            </div>
            {Number(f.weightKg) > cls.capacityKg && <div className="mt-3"><Callout tone="bad">{cls.label} carries at most {cls.capacityKg.toLocaleString('en-IN')} kg.</Callout></div>}
          </Card>
          <Card title="Consignee & instructions" subtitle="The consignee gets a zero-login tracking link and a one-time dock PIN to confirm delivery.">
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Receiver name"><Input value={f.consigneeName} onChange={(e) => set('consigneeName', e.target.value)} placeholder="Stores manager" /></Field>
              <Field label="Receiver mobile"><Input value={f.consigneePhone} onChange={(e) => set('consigneePhone', e.target.value)} placeholder="+91 98…" /></Field>
              <Field label="Receiver GSTIN"><Input value={f.consigneeGstin} onChange={(e) => set('consigneeGstin', e.target.value.toUpperCase())} maxLength={15} /></Field>
              <Field label="Special instructions" className="sm:col-span-3"><Textarea rows={2} value={f.instructions} onChange={(e) => set('instructions', e.target.value)} placeholder="Dock timings, handling notes…" /></Field>
            </div>
          </Card>
          <Card title="Booking options">
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Payment" hint={f.settlementTrack === 'PA_ESCROW' ? 'Held in RBI-regulated escrow until proof of delivery' : 'Pay by bank transfer against invoice (UTR)'}><Select value={f.settlementTrack} onChange={(e) => set('settlementTrack', e.target.value)}><option value="PA_ESCROW">Escrow (recommended)</option><option value="OFF_ESCROW_UTR">Invoice + bank transfer</option></Select></Field>
              <Field label="How to find a carrier" hint={f.tenderMode === 'BID' ? 'Verified carriers bid for 45 min; best value × trust wins' : 'First verified carrier to accept wins'}><Select value={f.tenderMode} onChange={(e) => set('tenderMode', e.target.value)}><option value="FIXED">Instant book</option><option value="BID">Reverse auction</option></Select></Field>
              <Field label="Number of trucks"><Input type="number" min={1} max={20} value={f.trucks} onChange={(e) => set('trucks', e.target.value)} /></Field>
            </div>
            <label className="mt-4 flex items-center gap-2 text-sm"><input type="checkbox" checked={f.insuranceOpted} onChange={(e) => set('insuranceOpted', e.target.checked)} className="h-4 w-4" /> Add all-risk cargo insurance through a licensed partner</label>
          </Card>
        </div>
        <div className="space-y-4 xl:col-span-2">
          <div className="xl:sticky xl:top-20 space-y-4">
            <MapView height={240} markers={[{ id: 'o', lat: o.lat, lon: o.lon, kind: 'origin', label: o.name }, { id: 'd', lat: d.lat, lon: d.lon, kind: 'dest', label: d.name }]} lines={quote?.path ? [{ id: 'r', coords: quote.path.map((p: Any) => [p.lon, p.lat]) }] : []} fit />
            <Card title={<span className="flex items-center gap-2">Your price {quoting && <span className="text-xs font-normal text-ink-3">updating…</span>}</span>}>
              {qErr ? <Callout tone="bad">{qErr}</Callout> : !quote ? <div className="py-8 text-center text-sm text-ink-3">Calculating…</div> : (
                <div>
                  <div className="flex items-baseline justify-between">
                    <span className="text-3xl font-semibold tabular">{money(quote.totalMinor)}</span>
                    <Badge tone={quote.rateSource === 'CONTRACT' ? 'good' : 'brand'} icon={quote.rateSource === 'CONTRACT' ? <Lock size={11} /> : <Sparkles size={11} />}>{quote.rateSource === 'CONTRACT' ? 'Contract rate' : 'Market price'}</Badge>
                  </div>
                  <div className="mt-1 text-xs text-ink-3">{km(quote.distanceKm)} · about {duration(quote.transitMin)} including mandatory rest stops{Number(f.trucks) > 1 ? ` · per truck × ${f.trucks}` : ''}</div>
                  <ul className="mt-4 space-y-1.5 text-sm">
                    {quote.lines.map((l: Any) => <li key={l.label} className="flex justify-between gap-3"><span className="text-ink-2">{l.label}</span><span className="tabular">{money(l.amountMinor)}</span></li>)}
                    <li className="flex justify-between gap-3"><span className="text-ink-2">GST ({quote.gstMode.replace(/_/g, ' ')})</span><span className="tabular">{money(quote.gstMinor)}</span></li>
                  </ul>
                  {quote.benchmark && (
                    <div className="mt-4 rounded-lg bg-slate-50 p-3">
                      <div className="mb-2 flex items-center gap-1.5 text-xs font-medium text-ink-2"><TrendingUp size={13} /> Fair-price check · {quote.benchmark.source === 'MARKET_INDEX' ? `${quote.benchmark.samples} recent trips on this lane` : 'class benchmark'}</div>
                      <div className="relative h-2 rounded-full bg-gradient-to-r from-green-200 via-sky-200 to-amber-200">
                        <span className="absolute -top-1 h-4 w-1 rounded bg-ink" style={{ left: `${Math.max(2, Math.min(98, ((quote.priceMinor - quote.benchmark.lowMinor) / Math.max(1, quote.benchmark.highMinor - quote.benchmark.lowMinor)) * 100))}%` }} />
                      </div>
                      <div className="mt-1.5 flex justify-between text-[11px] text-ink-3"><span>{money(quote.benchmark.lowMinor, { compact: true })}</span><span>typical {money(quote.benchmark.medianMinor, { compact: true })}</span><span>{money(quote.benchmark.highMinor, { compact: true })}</span></div>
                    </div>
                  )}
                  <div className="mt-3 flex items-center gap-2 text-xs text-ink-2"><Leaf size={14} className="text-good" /> {quote.carbon.wtwKg} kg CO₂e · {quote.carbon.intensityGPerTkm} g/t·km (well-to-wheel)</div>
                  <div className="mt-1 flex items-center gap-2 text-xs text-ink-2"><ShieldCheck size={14} className="text-brand" /> Only verified carriers with valid RC, insurance, fitness, permit and PUC can accept</div>
                  <Button className="mt-5 w-full" size="lg" onClick={() => void book()} loading={booking} disabled={!quote || Number(f.weightKg) > cls.capacityKg} icon={<ArrowRight size={18} />}>Book {Number(f.trucks) > 1 ? `${f.trucks} trucks` : 'now'}</Button>
                  <p className="mt-2 text-center text-[11px] text-ink-3">Price held for 30 minutes. Free cancellation until 4 hours before pickup.</p>
                </div>
              )}
            </Card>
          </div>
        </div>
      </div>
    </Page>
  );
}
