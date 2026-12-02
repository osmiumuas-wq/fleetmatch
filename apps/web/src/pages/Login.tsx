import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { Building2, Radar, Smartphone, Store, Truck } from 'lucide-react';
import { api } from '../lib/api';
import { homeFor, type Me } from '../lib/auth';
import { Button, Callout, Field, Input } from '../components/ui';
import { errorMessage } from '../lib/api';

const DEMO = [
  { group: 'Shippers', icon: Building2, accounts: [['priya@sundaramtextiles.in', 'Priya · Sundaram Textiles (owner)'], ['arjun@kaveriagro.in', 'Arjun · Kaveri Agro Foods'], ['meera@bharatsteel.in', 'Meera · Bharat Steel']] },
  { group: 'Fleets', icon: Truck, accounts: [['senthil@namakkalroadways.in', 'Senthil · Namakkal Roadways (owner)'], ['kavitha@namakkalroadways.in', 'Kavitha · dispatcher'], ['rahul@westernexpress.in', 'Rahul · Western Express'], ['arun@aruntransport.in', 'Arun · Arun Transport (3 trucks)']] },
  { group: 'Service partners', icon: Store, accounts: [['partner@dhabacollective.in', 'Highway Dhaba Collective'], ['partner@truload.in', 'TruLoad Weighbridges'], ['partner@safehalt.in', 'SafeHalt Truck Parks']] },
  { group: 'FleetMatch operations', icon: Radar, accounts: [['ops@fleetmatch.in', 'Anita · platform admin'], ['finance@fleetmatch.in', 'Karthik · finance ops'], ['risk@fleetmatch.in', 'Neha · risk analyst']] },
] as const;

export default function Login() {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nav = useNavigate();
  const [params] = useSearchParams();
  const qc = useQueryClient();
  const isLocal = ['localhost', '127.0.0.1'].includes(window.location.hostname) || import.meta.env.DEV;

  async function signIn(e?: string, p?: string) {
    setBusy(true);
    setError(null);
    try {
      await api.post('/api/v1/auth/login', { email: e ?? email, password: p ?? password });
      const me = await api.get<Me>('/api/v1/auth/me');
      qc.setQueryData(['me'], me);
      nav(params.get('next') ?? homeFor(me), { replace: true });
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid min-h-full lg:grid-cols-2">
      <div className="flex flex-col justify-center px-6 py-12 sm:px-12">
        <Link to="/" className="mb-10 flex items-center gap-2">
          <img src="/icon.svg" alt="" className="h-8 w-8" />
          <span className="text-lg font-semibold">FleetMatch <span className="text-sky-600">Ω</span></span>
        </Link>
        <div className="w-full max-w-sm">
          <h1 className="text-2xl font-semibold tracking-tight">Sign in</h1>
          <p className="mt-1 text-sm text-ink-3">Shippers, fleets, partners and FleetMatch operations.</p>
          <form className="mt-6 space-y-4" onSubmit={(ev) => { ev.preventDefault(); void signIn(); }}>
            <Field label="Work e-mail"><Input type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required /></Field>
            <Field label="Password"><Input type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required /></Field>
            {error && <Callout tone="bad">{error}</Callout>}
            <Button type="submit" className="w-full" size="lg" loading={busy}>Sign in</Button>
          </form>
          <div className="mt-6 flex items-center justify-between text-sm">
            <Link to="/signup" className="font-medium text-brand hover:underline">Create an organisation</Link>
            <Link to="/driver" className="inline-flex items-center gap-1 font-medium text-ink-2 hover:underline"><Smartphone size={15} /> Driver? Use the app</Link>
          </div>
        </div>
      </div>
      <div className="hidden bg-navy p-10 text-white lg:block">
        {isLocal ? (
          <div className="mx-auto max-w-lg">
            <h2 className="text-lg font-semibold">Demo network</h2>
            <p className="mt-1 text-sm text-slate-400">One click signs in as a seeded user (password <code className="rounded bg-white/10 px-1">fleetmatch123</code>). Drivers sign in at <Link to="/driver" className="text-sky-300 underline">/driver</Link> with +91 90000 00001 and the OTP shown on screen.</p>
            <div className="mt-6 space-y-5">
              {DEMO.map(({ group, icon: I, accounts }) => (
                <div key={group}>
                  <div className="mb-2 flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-slate-400"><I size={14} /> {group}</div>
                  <div className="grid gap-2">
                    {accounts.map(([e, label]) => (
                      <button key={e} onClick={() => void signIn(e, 'fleetmatch123')} disabled={busy} className="flex items-center justify-between rounded-xl bg-white/5 px-4 py-2.5 text-left text-sm ring-1 ring-white/10 hover:bg-white/10 disabled:opacity-60">
                        <span>{label}</span>
                        <span className="text-xs text-slate-400">{e}</span>
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ) : (
          <div className="mx-auto max-w-md self-center text-slate-300">
            <h2 className="text-2xl font-semibold text-white">Freight with proof, money with certainty.</h2>
            <p className="mt-3">Every trip carries a tamper-evident evidence chain and settles through a reconciled escrow ledger.</p>
          </div>
        )}
      </div>
    </div>
  );
}
