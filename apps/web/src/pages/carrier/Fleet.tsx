import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PLACES, VEHICLE_CLASSES, vehicleClass } from '@fleetmatch/shared';
import { Fuel, Plus, Truck, UserPlus, Wrench } from 'lucide-react';
import { api } from '../../lib/api';
import { useAction } from '../../lib/hooks';
import { useAuth } from '../../lib/auth';
import { dateOnly, kg, money, titleCase } from '../../lib/format';
import { Badge, Button, Card, Empty, Field, Grid, Input, Loading, Modal, Page, Select, Stat, StatePill, Table, Tabs } from '../../components/ui';

type Any = Record<string, any>;
const DOCS = ['VEHICLE_RC', 'VEHICLE_INSURANCE', 'VEHICLE_FITNESS', 'VEHICLE_PERMIT', 'VEHICLE_PUC'];

function DocChips({ creds, required }: { creds: Any[]; required: string[] }) {
  return (
    <div className="flex flex-wrap gap-1">
      {required.map((r) => {
        const c = creds.find((x) => x.type === r);
        const tone = !c ? 'bad' : c.health === 'EXPIRED' ? 'bad' : c.health === 'EXPIRING' ? 'warn' : c.health === 'UNVERIFIED' ? 'neutral' : 'good';
        return <Badge key={r} tone={tone} className="text-[10px]">{r.replace('VEHICLE_', '').replace('DRIVER_', '')}{c?.expiresInDays !== null && c?.expiresInDays !== undefined && c.expiresInDays <= 30 ? ` ${c.expiresInDays}d` : ''}{c?.tier === 'E3' ? ' ✓' : ''}</Badge>;
      })}
    </div>
  );
}

export default function Fleet() {
  const [tab, setTab] = useState('vehicles');
  const { can } = useAuth();
  const vehicles = useQuery({ queryKey: ['vehicles'], queryFn: () => api.get<Any[]>('/api/v1/fleet/vehicles?limit=200') });
  const drivers = useQuery({ queryKey: ['drivers'], queryFn: () => api.get<Any[]>('/api/v1/fleet/drivers?limit=200') });
  const maint = useQuery({ queryKey: ['maintenance'], queryFn: () => api.get<Any>('/api/v1/fleet/maintenance'), enabled: tab === 'health' });
  const fuel = useQuery({ queryKey: ['fuel'], queryFn: () => api.get<Any>('/api/v1/fleet/fuel'), enabled: tab === 'fuel' });
  const expenses = useQuery({ queryKey: ['fleet-expenses'], queryFn: () => api.get<Any[]>('/api/v1/fleet/expenses'), enabled: tab === 'expenses' });
  const [addV, setAddV] = useState(false);
  const [addD, setAddD] = useState(false);
  if (vehicles.isLoading || drivers.isLoading) return <Loading />;
  const v = vehicles.data ?? [];
  const d = drivers.data ?? [];
  return (
    <Page title="Fleet & drivers" subtitle="Registry with live document health. Expired documents block dispatch automatically (P10)." actions={can('fleet:manage') && <><Button variant="secondary" icon={<UserPlus size={16} />} onClick={() => setAddD(true)}>Add driver</Button><Button icon={<Plus size={16} />} onClick={() => setAddV(true)}>Add truck</Button></>}>
      <Grid cols={4}>
        <Stat label="Trucks" value={v.length} hint={`${v.filter((x) => x.availability === 'AVAILABLE').length} available`} icon={<Truck size={16} />} />
        <Stat label="Drivers" value={d.length} hint={`${d.filter((x) => x.has_app).length} on the driver app`} />
        <Stat label="Document issues" value={v.filter((x) => x.compliance?.status !== 'OK').length + d.filter((x) => x.compliance?.status !== 'OK').length} tone="warn" hint="Expired, expiring or unverified" />
        <Stat label="Owned trucks" value={v.filter((x) => x.ownership === 'OWNED').length} hint="≤ 10 with declaration → 0% TDS (s.393(4))" />
      </Grid>
      <div className="mt-4">
        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'vehicles', label: 'Trucks', count: v.length }, { value: 'drivers', label: 'Drivers', count: d.length }, { value: 'health', label: 'Fleet health' }, { value: 'fuel', label: 'Fuel' }, ...(can('fleet:manage') || can('finance:manage') ? [{ value: 'expenses', label: 'Driver expenses' }] : [])]} />
        {tab === 'vehicles' && (
          <Card padded={false}>
            <Table rows={v} empty={<Empty title="No trucks yet" />} columns={[
              { key: 'r', header: 'Registration', render: (x) => <div><div className="font-medium">{x.registration_no}</div><div className="text-xs text-ink-3">{x.make} {x.model} {x.year ?? ''}</div></div> },
              { key: 'c', header: 'Class', render: (x) => <div className="text-sm">{vehicleClass(x.vehicle_class).label}<div className="text-xs text-ink-3">{titleCase(x.body_type)} · {kg(x.capacity_kg)}</div></div> },
              { key: 'd', header: 'Documents', render: (x) => <DocChips creds={x.credentials} required={DOCS} /> },
              { key: 'a', header: 'Availability', render: (x) => <StatePill state={x.availability === 'ON_TRIP' ? 'IN_TRANSIT' : x.availability === 'AVAILABLE' ? 'ACTIVE' : 'PENDING'} label={titleCase(x.availability)} /> },
              { key: 'h', header: 'Base', render: (x) => PLACES.find((p) => p.code === x.home_base)?.name ?? '—' },
            ]} />
          </Card>
        )}
        {tab === 'drivers' && (
          <Card padded={false}>
            <Table rows={d} columns={[
              { key: 'n', header: 'Driver', render: (x) => <div><div className="font-medium">{x.name}</div><div className="text-xs text-ink-3">{x.phone_masked} · {x.languages?.join(', ')}</div></div> },
              { key: 'l', header: 'Licence', render: (x) => <div className="text-sm">{x.dl_masked}<div className="text-xs text-ink-3">valid to {dateOnly(x.dl_valid_to)}{x.hazmat_endorsed ? ' · hazmat' : ''}</div></div> },
              { key: 'r', header: 'Rating', render: (x) => (x.rating_avg ? `${Number(x.rating_avg).toFixed(1)} ★ (${x.rating_count})` : '—') },
              { key: 's', header: 'Safety', render: (x) => <Badge tone={x.safety_score >= 85 ? 'good' : 'warn'}>{x.safety_score}</Badge> },
              { key: 'app', header: 'App', render: (x) => (x.device_registered ? <Badge tone="good">device key ✓</Badge> : x.has_app ? <Badge>login</Badge> : <Badge tone="warn">proxy only</Badge>) },
              { key: 'a', header: 'Status', render: (x) => <StatePill state={x.availability === 'ON_TRIP' ? 'IN_TRANSIT' : 'ACTIVE'} label={titleCase(x.availability)} /> },
            ]} />
          </Card>
        )}
        {tab === 'health' && (maint.isLoading ? <Loading /> : (
          <div className="grid gap-4 lg:grid-cols-2">
            <Card title="Service schedule" subtitle="Fleet Health Intelligence: due by odometer or date" padded={false}>
              <Table rows={maint.data?.due ?? []} columns={[{ key: 'r', header: 'Truck', render: (x: Any) => x.registration_no }, { key: 'o', header: 'Odometer', align: 'right', render: (x: Any) => `${Number(x.odometer_km).toLocaleString('en-IN')} km` }, { key: 'n', header: 'Next service', render: (x: Any) => (x.next_service_due_km ? `${Number(x.next_service_due_km).toLocaleString('en-IN')} km` : x.next_service_due_at ? dateOnly(x.next_service_due_at) : '—') }, { key: 's', header: 'Status', render: (x: Any) => <Badge tone={x.service_status === 'OVERDUE' ? 'bad' : x.service_status === 'DUE_SOON' ? 'warn' : 'good'}>{titleCase(x.service_status)}</Badge> }]} />
            </Card>
            <Card title="Maintenance log" padded={false} action={can('fleet:manage') && <LogService vehicles={v} />}>
              <Table rows={maint.data?.records ?? []} empty={<Empty icon={<Wrench />} title="No records yet" />} columns={[{ key: 'r', header: 'Truck', render: (x: Any) => x.registration_no }, { key: 'k', header: 'Work', render: (x: Any) => titleCase(x.kind) }, { key: 'c', header: 'Cost', align: 'right', render: (x: Any) => money(x.cost_minor) }, { key: 'd', header: 'Date', render: (x: Any) => dateOnly(x.performed_at) }]} />
            </Card>
          </div>
        ))}
        {tab === 'fuel' && (fuel.isLoading ? <Loading /> : (
          <Card title="Fuel economy" subtitle="Fuel Intelligence: flags trucks under 75% of their class benchmark (leakage, theft or a mechanical issue)" padded={false}>
            <Table rows={fuel.data?.economy ?? []} empty={<Empty icon={<Fuel />} title="Log at least two fills per truck to see economy" />} columns={[{ key: 'r', header: 'Truck', render: (x: Any) => x.registrationNo }, { key: 'k', header: 'km/L', align: 'right', render: (x: Any) => x.kmpl ?? '—' }, { key: 'b', header: 'Benchmark', align: 'right', render: (x: Any) => x.benchmarkKmpl }, { key: 'c', header: '₹/km', align: 'right', render: (x: Any) => money(x.costPerKmMinor) }, { key: 'a', header: '', render: (x: Any) => (x.anomaly ? <Badge tone="bad">Investigate</Badge> : <Badge tone="good">Normal</Badge>) }]} />
          </Card>
        ))}
        {tab === 'expenses' && <ExpenseQueue rows={expenses.data ?? []} loading={expenses.isLoading} />}
      </div>
      <AddVehicle open={addV} onClose={() => setAddV(false)} />
      <AddDriver open={addD} onClose={() => setAddD(false)} />
    </Page>
  );
}

function ExpenseQueue({ rows, loading }: { rows: Any[]; loading: boolean }) {
  const review = useAction((a: { id: string; approve: boolean }) => api.post(`/api/v1/fleet/expenses/${a.id}/review`, { approve: a.approve }), { success: 'Expense reviewed', invalidate: [['fleet-expenses']] });
  if (loading) return <Loading />;
  return (
    <Card title="Driver expense claims" subtitle="Approved claims are added to the driver's income ledger as reimbursements" padded={false}>
      <Table rows={rows} empty={<Empty title="No claims" />} columns={[{ key: 'd', header: 'Driver', render: (x) => x.driver_name }, { key: 'c', header: 'Category', render: (x) => titleCase(x.category) }, { key: 'n', header: 'Note', render: (x) => x.note ?? '—' }, { key: 'a', header: 'Amount', align: 'right', render: (x) => money(x.amount_minor) }, { key: 's', header: 'Status', render: (x) => <StatePill state={x.status === 'SUBMITTED' ? 'PENDING' : x.status === 'APPROVED' ? 'ACTIVE' : 'REJECTED'} label={titleCase(x.status)} /> }, { key: 'x', header: '', align: 'right', render: (x) => x.status === 'SUBMITTED' && <span className="flex justify-end gap-1"><Button size="sm" variant="secondary" onClick={() => review.mutate({ id: x.id, approve: false })}>Reject</Button><Button size="sm" onClick={() => review.mutate({ id: x.id, approve: true })}>Approve</Button></span> }]} />
    </Card>
  );
}

function LogService({ vehicles }: { vehicles: Any[] }) {
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ vehicleId: vehicles[0]?.id ?? '', kind: 'SERVICE', odometerKm: '', cost: '', nextDueKm: '' });
  const act = useAction(() => api.post('/api/v1/fleet/maintenance', { vehicleId: f.vehicleId, kind: f.kind, odometerKm: Number(f.odometerKm) || undefined, costMinor: Math.round(Number(f.cost || 0) * 100), nextDueKm: Number(f.nextDueKm) || undefined }), { success: 'Maintenance logged', invalidate: [['maintenance']], onSuccess: () => setOpen(false) });
  return (
    <>
      <Button size="sm" variant="secondary" icon={<Plus size={14} />} onClick={() => setOpen(true)}>Log work</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="Log maintenance" footer={<Button onClick={() => act.mutate(undefined)} loading={act.isPending}>Save</Button>}>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Truck"><Select value={f.vehicleId} onChange={(e) => setF({ ...f, vehicleId: e.target.value })}>{vehicles.map((v) => <option key={v.id} value={v.id}>{v.registration_no}</option>)}</Select></Field>
          <Field label="Work"><Select value={f.kind} onChange={(e) => setF({ ...f, kind: e.target.value })}>{['SERVICE', 'REPAIR', 'TYRE', 'BATTERY', 'INSPECTION', 'ACCIDENT'].map((k) => <option key={k}>{k}</option>)}</Select></Field>
          <Field label="Odometer (km)"><Input type="number" value={f.odometerKm} onChange={(e) => setF({ ...f, odometerKm: e.target.value })} /></Field>
          <Field label="Cost (₹)"><Input type="number" value={f.cost} onChange={(e) => setF({ ...f, cost: e.target.value })} /></Field>
          <Field label="Next due at (km)"><Input type="number" value={f.nextDueKm} onChange={(e) => setF({ ...f, nextDueKm: e.target.value })} /></Field>
        </div>
      </Modal>
    </>
  );
}

function AddVehicle({ open, onClose }: { open: boolean; onClose: () => void }) {
  const yearAhead = new Date(Date.now() + 365 * 86400_000).toISOString().slice(0, 10);
  const [f, setF] = useState({ registrationNo: '', vehicleClass: 'MCV_22FT', make: '', model: '', year: 2022, homeBase: 'NMK', docs: Object.fromEntries(DOCS.map((d) => [d, yearAhead])) as Record<string, string> });
  const act = useAction(() => api.post('/api/v1/fleet/vehicles', { registrationNo: f.registrationNo, vehicleClass: f.vehicleClass, make: f.make || undefined, model: f.model || undefined, year: Number(f.year), homeBase: f.homeBase, documents: DOCS.map((type) => ({ type, validTo: f.docs[type] })) }), { success: 'Truck added — documents will be verified with VAHAN before its first trip', invalidate: [['vehicles']], onSuccess: onClose });
  return (
    <Modal wide open={open} onClose={onClose} title="Add a truck" footer={<Button onClick={() => act.mutate(undefined)} disabled={f.registrationNo.length < 6} loading={act.isPending}>Add truck</Button>}>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field label="Registration no." hint="e.g. TN28AB1234"><Input value={f.registrationNo} onChange={(e) => setF({ ...f, registrationNo: e.target.value.toUpperCase() })} /></Field>
        <Field label="Class" className="sm:col-span-2"><Select value={f.vehicleClass} onChange={(e) => setF({ ...f, vehicleClass: e.target.value })}>{VEHICLE_CLASSES.map((v) => <option key={v.code} value={v.code}>{v.label}</option>)}</Select></Field>
        <Field label="Make"><Input value={f.make} onChange={(e) => setF({ ...f, make: e.target.value })} placeholder="Ashok Leyland" /></Field>
        <Field label="Model"><Input value={f.model} onChange={(e) => setF({ ...f, model: e.target.value })} /></Field>
        <Field label="Home base"><Select value={f.homeBase} onChange={(e) => setF({ ...f, homeBase: e.target.value })}>{PLACES.map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</Select></Field>
      </div>
      <div className="mt-4 text-xs font-medium text-ink-2">Document validity</div>
      <div className="mt-2 grid gap-3 sm:grid-cols-5">
        {DOCS.map((d) => <Field key={d} label={d.replace('VEHICLE_', '')}><Input type="date" value={f.docs[d]} onChange={(e) => setF({ ...f, docs: { ...f.docs, [d]: e.target.value } })} /></Field>)}
      </div>
    </Modal>
  );
}

function AddDriver({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [f, setF] = useState({ name: '', phone: '', dlNumber: '', dlValidTo: new Date(Date.now() + 3 * 365 * 86400_000).toISOString().slice(0, 10), languages: 'ta,en', hazmat: false });
  const act = useAction(() => api.post('/api/v1/fleet/drivers', { name: f.name, phone: f.phone, dlNumber: f.dlNumber, dlValidTo: f.dlValidTo, languages: f.languages.split(',').map((s) => s.trim()).filter(Boolean), hazmatEndorsed: f.hazmat }), { success: 'Driver added — they can sign in to the driver app with their mobile number', invalidate: [['drivers']], onSuccess: onClose });
  return (
    <Modal open={open} onClose={onClose} title="Add a driver" footer={<Button onClick={() => act.mutate(undefined)} disabled={!f.name || !f.phone || !f.dlNumber} loading={act.isPending}>Add driver</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Full name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="Mobile"><Input value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} placeholder="+91 98…" /></Field>
        <Field label="Driving licence no."><Input value={f.dlNumber} onChange={(e) => setF({ ...f, dlNumber: e.target.value.toUpperCase() })} /></Field>
        <Field label="Licence valid to"><Input type="date" value={f.dlValidTo} onChange={(e) => setF({ ...f, dlValidTo: e.target.value })} /></Field>
        <Field label="Languages" hint="en, hi, ta, te, kn, mr, pa…"><Input value={f.languages} onChange={(e) => setF({ ...f, languages: e.target.value })} /></Field>
        <label className="mt-6 flex items-center gap-2 text-sm"><input type="checkbox" checked={f.hazmat} onChange={(e) => setF({ ...f, hazmat: e.target.checked })} /> Hazmat endorsement</label>
      </div>
      <p className="mt-3 text-xs text-ink-3">The phone number, licence number and date of birth are stored encrypted in the personal-data vault and can be erased on the driver's request.</p>
    </Modal>
  );
}
