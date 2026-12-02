import { useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { PLACES } from '@fleetmatch/shared';
import { Building2, Store, Truck, Users } from 'lucide-react';
import { api, errorMessage } from '../lib/api';
import { homeFor, type Me } from '../lib/auth';
import { Button, Callout, Field, Input, Select, cx } from '../components/ui';

const TYPES = [
  { v: 'SHIPPER', label: 'Shipper', body: 'I need trucks to move my goods', icon: Building2 },
  { v: 'CARRIER', label: 'Fleet owner', body: 'I run trucks and drivers', icon: Truck },
  { v: 'BROKER', label: 'Broker / 3PL', body: 'I arrange freight for others', icon: Users },
  { v: 'PARTNER', label: 'Service partner', body: 'Dhaba, garage, parking, fuel, warehouse…', icon: Store },
] as const;

export default function Signup() {
  const [form, setForm] = useState({ orgType: 'SHIPPER', orgName: '', name: '', email: '', password: '', phone: '', placeCode: 'MAA', gstin: '' });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nav = useNavigate();
  const qc = useQueryClient();
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [k]: e.target.value });

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      const place = PLACES.find((p) => p.code === form.placeCode);
      await api.post('/api/v1/auth/signup', { ...form, city: place?.name, gstin: form.gstin || undefined, phone: form.phone || undefined });
      const me = await api.get<Me>('/api/v1/auth/me');
      qc.setQueryData(['me'], me);
      nav(homeFor(me), { replace: true });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="min-h-full bg-canvas px-4 py-10">
      <div className="mx-auto max-w-2xl">
        <Link to="/" className="mb-8 flex items-center gap-2"><img src="/icon.svg" alt="" className="h-8 w-8" /><span className="text-lg font-semibold">FleetMatch <span className="text-sky-600">Ω</span></span></Link>
        <div className="rounded-2xl border border-line bg-white p-6 sm:p-8">
          <h1 className="text-2xl font-semibold tracking-tight">Create your organisation</h1>
          <p className="mt-1 text-sm text-ink-3">You become the owner and can invite your team afterwards. Verification (PAN/GSTIN, payment KYC) happens in Settings.</p>
          <form className="mt-6 space-y-5" onSubmit={(e) => { e.preventDefault(); void submit(); }}>
            <div className="grid gap-3 sm:grid-cols-2">
              {TYPES.map(({ v, label, body, icon: I }) => (
                <button type="button" key={v} onClick={() => setForm({ ...form, orgType: v })} className={cx('flex items-start gap-3 rounded-xl border p-4 text-left transition', form.orgType === v ? 'border-ink ring-2 ring-ink/10' : 'border-line hover:border-slate-300')}>
                  <I size={20} className="mt-0.5 text-brand" />
                  <span><span className="block font-medium">{label}</span><span className="block text-xs text-ink-3">{body}</span></span>
                </button>
              ))}
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
              <Field label="Organisation name"><Input value={form.orgName} onChange={set('orgName')} required minLength={2} /></Field>
              <Field label="City"><Select value={form.placeCode} onChange={set('placeCode')}>{PLACES.map((p) => <option key={p.code} value={p.code}>{p.name}, {p.state}</option>)}</Select></Field>
              <Field label="Your name"><Input value={form.name} onChange={set('name')} required minLength={2} /></Field>
              <Field label="Mobile (optional)"><Input value={form.phone} onChange={set('phone')} placeholder="+91 98xxxxxxxx" /></Field>
              <Field label="Work e-mail"><Input type="email" value={form.email} onChange={set('email')} required /></Field>
              <Field label="Password" hint="At least 8 characters"><Input type="password" value={form.password} onChange={set('password')} required minLength={8} /></Field>
              <Field label="GSTIN (optional)" className="sm:col-span-2"><Input value={form.gstin} onChange={(e) => setForm({ ...form, gstin: e.target.value.toUpperCase() })} placeholder="33AABCS1234F1Z5" maxLength={15} /></Field>
            </div>
            {error && <Callout tone="bad">{error}</Callout>}
            <Button type="submit" size="lg" className="w-full" loading={busy}>Create account</Button>
            <p className="text-center text-xs text-ink-3">By continuing you agree to the platform terms and the DPDP privacy notice. Personal data is encrypted and can be erased on request.</p>
          </form>
        </div>
        <p className="mt-4 text-center text-sm text-ink-3">Already registered? <Link to="/login" className="font-medium text-brand hover:underline">Sign in</Link></p>
      </div>
    </div>
  );
}
