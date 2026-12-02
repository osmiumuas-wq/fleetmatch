import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { BadgeCheck, Copy, Download, KeyRound, Plus, ShieldCheck, Trash2, Upload, Webhook } from 'lucide-react';
import { ROLE_PERMISSIONS } from '@fleetmatch/shared';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction } from '../../lib/hooks';
import { ago, dateOnly, dateTime, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Empty, Field, Input, KeyVal, Loading, Modal, Page, Select, StatePill, Table, Tabs, Textarea, useToast } from '../../components/ui';

type Any = Record<string, any>;

export default function Settings() {
  const { me, can } = useAuth();
  const [params, setParams] = useSearchParams();
  const tabs = [
    { value: 'org', label: 'Organisation' },
    ...(can('org:manage') ? [{ value: 'team', label: 'Team' }] : []),
    ...(!me?.isPlatform ? [{ value: 'trust', label: 'TrustGraph' }] : []),
    ...(can('dev:manage') ? [{ value: 'developer', label: 'API & webhooks' }] : []),
    { value: 'privacy', label: 'Privacy' },
    ...(can('org:manage') ? [{ value: 'activity', label: 'Activity log' }] : []),
  ];
  const tab = tabs.some((t) => t.value === params.get('tab')) ? params.get('tab')! : 'org';
  return (
    <Page title="Settings" subtitle={`${me?.org.name} · ${me?.role.toLowerCase()}`}>
      <Tabs value={tab} onChange={(v) => setParams({ tab: v }, { replace: true })} tabs={tabs} />
      {tab === 'org' && <OrgTab />}
      {tab === 'team' && <TeamTab />}
      {tab === 'trust' && <TrustTab />}
      {tab === 'developer' && <DeveloperTab />}
      {tab === 'privacy' && <PrivacyTab />}
      {tab === 'activity' && <ActivityTab />}
    </Page>
  );
}

// ---------------------------------------------------------------- organisation
const ORG_DOCS: Record<string, string> = { ORG_PAN: 'PAN', ORG_GSTIN: 'GSTIN certificate', ORG_TDS_DECL: 'TDS declaration (s.393 transporter, ≤10 vehicles)', ORG_PA_KYC: 'Payment-aggregator KYC pack' };

function OrgTab() {
  const { me, can, refresh } = useAuth();
  const q = useQuery({ queryKey: ['org'], queryFn: () => api.get<Any>('/api/v1/org') });
  const places = useQuery({ queryKey: ['places-all'], queryFn: () => api.get<Any[]>('/api/v1/places?limit=200'), staleTime: Infinity });
  const [f, setF] = useState<Any>({});
  const [upload, setUpload] = useState<string | null>(null);
  useEffect(() => {
    if (q.data) setF({ name: q.data.name, city: q.data.city ?? '', placeCode: q.data.place_code ?? '', ...q.data.settings });
  }, [q.data]);
  const save = useAction(
    () => api.patch('/api/v1/org/settings', {
      name: f.name, city: f.city || undefined, placeCode: f.placeCode || undefined, gstRegime: f.gstRegime || undefined, tdsCategory: f.tdsCategory || undefined,
      defaultSettlementTrack: f.defaultSettlementTrack || undefined, defaultTenderMode: f.defaultTenderMode || undefined, preferredLanguage: f.preferredLanguage || undefined,
    }),
    { success: 'Settings saved', invalidate: [['org']], onSuccess: () => void refresh() },
  );
  if (q.isLoading) return <Loading />;
  const o = q.data!;
  const edit = can('org:manage');
  const shipper = o.type === 'SHIPPER';
  const carrier = o.type === 'CARRIER' || o.type === 'BROKER';
  const set = (k: string) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const docs = Object.keys(ORG_DOCS).filter((k) => (k === 'ORG_TDS_DECL' ? carrier : k === 'ORG_PA_KYC' ? !shipper && o.type !== 'PLATFORM' : true));
  return (
    <div className="grid gap-4 xl:grid-cols-3">
      <Card title="Business profile" className="xl:col-span-2">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name"><Input value={f.name ?? ''} onChange={set('name')} disabled={!edit} /></Field>
          <Field label="City"><Input value={f.city ?? ''} onChange={set('city')} disabled={!edit} /></Field>
          <Field label="Home location"><Select value={f.placeCode ?? ''} onChange={set('placeCode')} disabled={!edit}><option value="">—</option>{[...(places.data ?? [])].sort((a, b) => a.name.localeCompare(b.name)).map((p) => <option key={p.code} value={p.code}>{p.name}</option>)}</Select></Field>
          <Field label="Language"><Select value={f.preferredLanguage ?? 'en'} onChange={set('preferredLanguage')} disabled={!edit}><option value="en">English</option><option value="hi">हिन्दी</option><option value="ta">தமிழ்</option></Select></Field>
          {carrier && <Field label="GST regime for your freight bills" hint="GTA 5% under reverse charge is the default for most transporters"><Select value={f.gstRegime ?? ''} onChange={set('gstRegime')} disabled={!edit}><option value="">Choose…</option><option value="GTA_RCM_5">GTA 5% — reverse charge (RCM)</option><option value="GTA_FCM_5">GTA 5% — forward charge, no ITC</option><option value="GTA_FCM_18">GTA 18% — forward charge with ITC</option><option value="EXEMPT_NON_GTA">Not a GTA (exempt)</option></Select></Field>}
          {carrier && <Field label="TDS category"><Select value={f.tdsCategory ?? ''} onChange={set('tdsCategory')} disabled={!edit}><option value="">Choose…</option><option value="INDIVIDUAL">Individual</option><option value="HUF">HUF</option><option value="FIRM">Firm</option><option value="COMPANY">Company</option></Select></Field>}
          {shipper && <Field label="Default payment track"><Select value={f.defaultSettlementTrack ?? 'PA_ESCROW'} onChange={set('defaultSettlementTrack')} disabled={!edit}><option value="PA_ESCROW">Escrow via payment aggregator</option><option value="OFF_ESCROW_UTR">Direct bank transfer with UTR</option></Select></Field>}
          {shipper && <Field label="Default tender mode"><Select value={f.defaultTenderMode ?? 'FIXED'} onChange={set('defaultTenderMode')} disabled={!edit}><option value="FIXED">Fixed price (instant book)</option><option value="BID">Invite bids</option></Select></Field>}
        </div>
        {edit && <Button className="mt-4" onClick={() => save.mutate(undefined)} loading={save.isPending}>Save changes</Button>}
      </Card>
      <div className="space-y-4">
        <Card title="Verification">
          <KeyVal cols={1} items={[['KYC', <StatePill state={o.kyc_status === 'VERIFIED' ? 'ACTIVE' : o.kyc_status === 'REJECTED' ? 'BLOCKED' : 'PENDING'} label={o.kyc_status.toLowerCase()} />], ['GSTIN', o.gstin ?? '—'], ['PAN', o.pan_masked ?? '—'], ['Member since', dateOnly(o.created_at)], ['Organisation type', titleCase(o.type)]]} />
        </Card>
        <Card title="Business documents" padded={false}>
          <ul className="divide-y divide-line">
            {docs.map((k) => {
              const c = (o.credentials as Any[]).find((x) => x.type === k);
              return (
                <li key={k} className="flex items-center justify-between gap-2 px-4 py-2.5 text-sm">
                  <div className="min-w-0"><div className="font-medium">{ORG_DOCS[k]}</div><div className="text-xs text-ink-3">{c ? `${titleCase(c.status)}${c.verification_tier ? ` · ${c.verification_tier}` : ''}${c.valid_to ? ` · valid to ${dateOnly(c.valid_to)}` : ''}` : 'Not submitted'}</div></div>
                  {c?.status === 'VERIFIED' ? <BadgeCheck size={18} className="text-good" aria-label="Verified" /> : can('org:manage') && <Button size="sm" variant="secondary" icon={<Upload size={13} />} onClick={() => setUpload(k)}>{c ? 'Replace' : 'Upload'}</Button>}
                </li>
              );
            })}
          </ul>
        </Card>
      </div>
      <UploadDoc type={upload} orgId={me?.org.id ?? ''} onClose={() => setUpload(null)} />
    </div>
  );
}

function UploadDoc({ type, orgId, onClose }: { type: string | null; orgId: string; onClose: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [number, setNumber] = useState('');
  const [validTo, setValidTo] = useState('');
  const act = useAction(
    async () => {
      const up = await api.upload(file!, { purpose: 'DOCUMENT', docType: type!, entityType: 'org', entityId: orgId, retentionTier: 'STATUTORY_72M' }, file!.name);
      return api.post('/api/v1/fleet/credentials', { subjectType: 'ORG', subjectId: orgId, type, number: number || undefined, validTo: validTo || undefined, fileId: up.id });
    },
    { success: 'Submitted for verification', invalidate: [['org']], onSuccess: () => { setFile(null); setNumber(''); setValidTo(''); onClose(); } },
  );
  return (
    <Modal open={!!type} onClose={onClose} title={`Upload ${type ? ORG_DOCS[type] : ''}`} footer={<Button onClick={() => act.mutate(undefined)} disabled={!file} loading={act.isPending}>Submit</Button>}>
      <div className="space-y-3">
        <Field label="Document (PDF or photo, max 10 MB)"><Input type="file" accept="application/pdf,image/*" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></Field>
        <Field label="Document number" hint="Stored encrypted; only the last characters are shown"><Input value={number} onChange={(e) => setNumber(e.target.value.toUpperCase())} /></Field>
        <Field label="Valid until (if it expires)"><Input type="date" value={validTo} onChange={(e) => setValidTo(e.target.value)} /></Field>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- team
function TeamTab() {
  const { me } = useAuth();
  const q = useQuery({ queryKey: ['team'], queryFn: () => api.get<Any[]>('/api/v1/org/team') });
  const [open, setOpen] = useState(false);
  const disable = useAction((id: string) => api.del(`/api/v1/org/team/${id}`), { success: 'Access removed', invalidate: [['team']] });
  if (q.isLoading) return <Loading />;
  return (
    <Card title="People with access" padded={false} action={<Button size="sm" icon={<Plus size={14} />} onClick={() => setOpen(true)}>Add person</Button>}>
      <Table rows={q.data ?? []} columns={[
        { key: 'n', header: 'Name', render: (m: Any) => <div><div className="font-medium">{m.name}</div><div className="text-xs text-ink-3">{m.email ?? m.phone_masked ?? ''}</div></div> },
        { key: 'r', header: 'Role', render: (m: Any) => <Badge>{m.role.toLowerCase()}</Badge> },
        { key: 's', header: 'Status', render: (m: Any) => <StatePill state={m.status} label={m.status.toLowerCase()} /> },
        { key: 'l', header: 'Last sign-in', render: (m: Any) => ago(m.last_login_at) },
        { key: 'a', header: '', align: 'right', render: (m: Any) => m.user_id !== me?.user.id && m.status === 'ACTIVE' && <Button size="sm" variant="ghost" icon={<Trash2 size={13} />} onClick={() => disable.mutate(m.id)}>Remove</Button> },
      ]} />
      <AddMember open={open} onClose={() => setOpen(false)} />
    </Card>
  );
}

function AddMember({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { me } = useAuth();
  const roles = Object.keys((ROLE_PERMISSIONS as Record<string, Record<string, unknown>>)[me?.org.type ?? 'SHIPPER'] ?? {}).filter((r) => r !== 'DRIVER' && (r !== 'OWNER' || me?.role === 'OWNER'));
  const [f, setF] = useState({ name: '', email: '', role: 'VIEWER', password: '' });
  const act = useAction(() => api.post('/api/v1/org/team', f), { success: 'Added — share the temporary password securely', invalidate: [['team']], onSuccess: () => { setF({ name: '', email: '', role: 'VIEWER', password: '' }); onClose(); } });
  return (
    <Modal open={open} onClose={onClose} title="Add a person" footer={<Button onClick={() => act.mutate(undefined)} disabled={f.name.length < 2 || !f.email.includes('@') || f.password.length < 8} loading={act.isPending}>Add</Button>}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name"><Input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
        <Field label="E-mail"><Input type="email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
        <Field label="Role"><Select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>{roles.map((r) => <option key={r} value={r}>{titleCase(r)}</option>)}</Select></Field>
        <Field label="Temporary password" hint="At least 8 characters"><Input type="password" autoComplete="new-password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></Field>
      </div>
      <p className="mt-3 text-xs text-ink-3">Drivers are added from Fleet & drivers and sign in with a one-time code on their phone.</p>
    </Modal>
  );
}

// ---------------------------------------------------------------- TrustGraph
function TrustTab() {
  const q = useQuery({ queryKey: ['trust'], queryFn: () => api.get<Any>('/api/v1/trust') });
  const [appeal, setAppeal] = useState<Any | null>(null);
  if (q.isLoading) return <Loading />;
  const d = q.data!;
  const appealed = new Set((d.appeals as Any[]).map((a) => a.subject));
  return (
    <div className="grid gap-4 xl:grid-cols-3">
      <Card title="Your trust score" subtitle="A transparent sum of named parts — no hidden model">
        <div className="mb-4 flex items-baseline gap-2"><span className="text-5xl font-semibold tabular">{d.score}</span><span className="text-ink-3">/ 100</span></div>
        <ul className="space-y-2">
          {(d.components as Any[]).map((c) => (
            <li key={c.key} className="flex items-start justify-between gap-3 text-sm">
              <div><div className="font-medium">{c.label}</div><div className="text-xs text-ink-3">{c.detail}</div></div>
              <span className={`tabular font-medium ${c.points > 0 ? 'text-good-ink' : c.points < 0 ? 'text-critical' : 'text-ink-3'}`}>{c.points > 0 ? '+' : ''}{c.points}</span>
            </li>
          ))}
        </ul>
      </Card>
      <Card title="Recorded events" subtitle="Every adverse event can be appealed; a person reviews each appeal" className="xl:col-span-2" padded={false}>
        <Table rows={d.events} empty={<Empty icon={<ShieldCheck />} title="No events recorded" />} columns={[
          { key: 'k', header: 'Event', render: (e: Any) => <div><div className="font-medium">{titleCase(e.kind)}</div><div className="text-xs text-ink-3">{e.reason}</div></div> },
          { key: 'd', header: 'Points', align: 'right', render: (e: Any) => <Badge tone={e.delta < 0 ? 'bad' : 'good'}>{e.delta > 0 ? '+' : ''}{e.delta}</Badge> },
          { key: 's', header: 'Status', render: (e: Any) => titleCase(e.status) },
          { key: 'w', header: 'When', render: (e: Any) => dateOnly(e.created_at) },
          { key: 'a', header: '', align: 'right', render: (e: Any) => e.delta < 0 && e.status === 'ACTIVE' && !appealed.has(e.id) && <Button size="sm" variant="secondary" onClick={() => setAppeal(e)}>Appeal</Button> },
        ]} />
        {(d.appeals as Any[]).length > 0 && (
          <div className="border-t border-line">
            <div className="px-4 pt-3 text-xs font-semibold uppercase tracking-wide text-ink-3">Your appeals</div>
            <Table rows={d.appeals} dense columns={[{ key: 'r', header: 'Reason', render: (a: Any) => <span className="text-xs">{a.reason}</span> }, { key: 's', header: 'Status', render: (a: Any) => <Badge tone={a.status === 'ACCEPTED' ? 'good' : a.status === 'REJECTED' ? 'neutral' : 'warn'}>{a.status.toLowerCase()}</Badge> }, { key: 'o', header: 'Outcome', render: (a: Any) => <span className="text-xs">{a.resolution ?? '—'}</span> }]} />
          </div>
        )}
      </Card>
      {(d.ratings as Any[]).length > 0 && (
        <Card title="What counterparties said" className="xl:col-span-3" padded={false}>
          <Table rows={d.ratings} dense columns={[{ key: 's', header: 'Stars', render: (r: Any) => '★'.repeat(r.stars) }, { key: 't', header: 'Tags', render: (r: Any) => (r.tags ?? []).map((t: string) => <Badge key={t} className="mr-1">{titleCase(t)}</Badge>) }, { key: 'c', header: 'Comment', render: (r: Any) => <span className="text-xs">{r.comment ?? ''}</span> }, { key: 'w', header: 'When', render: (r: Any) => dateOnly(r.created_at) }]} />
        </Card>
      )}
      <AppealModal event={appeal} onClose={() => setAppeal(null)} />
    </div>
  );
}

function AppealModal({ event, onClose }: { event: Any | null; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const act = useAction(() => api.post(`/api/v1/trust/events/${event!.id}/appeal`, { reason }), { success: 'Appeal filed — a reviewer will respond', invalidate: [['trust']], onSuccess: () => { setReason(''); onClose(); } });
  return (
    <Modal open={!!event} onClose={onClose} title="Appeal this event" footer={<Button onClick={() => act.mutate(undefined)} disabled={reason.length < 10} loading={act.isPending}>File appeal</Button>}>
      <p className="mb-3 text-sm text-ink-2">{titleCase(event?.kind)}: {event?.reason}</p>
      <Field label="Why it should be reversed" hint="At least 10 characters. Mention trip references or documents."><Textarea rows={4} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
    </Modal>
  );
}

// ---------------------------------------------------------------- developer platform
const SCOPES = ['shipments:read', 'shipments:write', 'trips:read', 'tenders:read', 'tenders:write', 'finance:read', 'webhooks:manage'];

function DeveloperTab() {
  const toast = useToast();
  const keys = useQuery({ queryKey: ['api-keys'], queryFn: () => api.get<Any[]>('/api/v1/developer/keys') });
  const hooks = useQuery({ queryKey: ['webhooks'], queryFn: () => api.get<Any>('/api/v1/developer/webhooks') });
  const [newKey, setNewKey] = useState<Any | null>(null);
  const [kf, setKf] = useState({ name: '', scopes: ['shipments:read', 'trips:read'] });
  const [hf, setHf] = useState({ url: '', events: [] as string[] });
  const [secret, setSecret] = useState<Any | null>(null);
  const createKey = useAction(() => api.post<Any>('/api/v1/developer/keys', kf), { invalidate: [['api-keys']], onSuccess: (r: Any) => { setNewKey(r); setKf({ ...kf, name: '' }); } });
  const revoke = useAction((id: string) => api.del(`/api/v1/developer/keys/${id}`), { success: 'Key revoked', invalidate: [['api-keys']] });
  const createHook = useAction(() => api.post<Any>('/api/v1/developer/webhooks', hf), { invalidate: [['webhooks']], onSuccess: (r: Any) => { setSecret(r); setHf({ url: '', events: [] }); } });
  const disableHook = useAction((id: string) => api.del(`/api/v1/developer/webhooks/${id}`), { success: 'Endpoint disabled', invalidate: [['webhooks']] });
  const copy = (t: string) => void navigator.clipboard?.writeText(t).then(() => toast.success('Copied'));
  const catalogue: Any[] = hooks.data?.catalogue ?? [];
  return (
    <div className="space-y-4">
      <Callout tone="info" title="FleetMatch API">Full OpenAPI reference at <a className="font-medium underline" href="/docs" target="_blank" rel="noreferrer">/docs</a>. Authenticate with <code className="rounded bg-white/60 px-1">Authorization: Bearer &lt;key&gt;</code>. Every write accepts an <code className="rounded bg-white/60 px-1">Idempotency-Key</code> header.</Callout>
      <div className="grid gap-4 xl:grid-cols-2">
        <Card title="API keys" padded={false}>
          <div className="flex flex-wrap items-end gap-2 border-b border-line p-4">
            <Field label="Name" className="min-w-40 flex-1"><Input value={kf.name} onChange={(e) => setKf({ ...kf, name: e.target.value })} placeholder="ERP integration" /></Field>
            <Button icon={<KeyRound size={14} />} onClick={() => createKey.mutate(undefined)} disabled={kf.name.length < 2 || !kf.scopes.length} loading={createKey.isPending}>Create key</Button>
            <div className="flex w-full flex-wrap gap-2">{SCOPES.map((s) => <label key={s} className="flex items-center gap-1 text-xs"><input type="checkbox" checked={kf.scopes.includes(s)} onChange={(e) => setKf({ ...kf, scopes: e.target.checked ? [...kf.scopes, s] : kf.scopes.filter((x) => x !== s) })} />{s}</label>)}</div>
          </div>
          {keys.isLoading ? <Loading /> : <Table rows={keys.data ?? []} dense empty={<Empty title="No keys yet" />} columns={[
            { key: 'n', header: 'Key', render: (k: Any) => <div><div className="font-medium">{k.name}</div><div className="font-mono text-[11px] text-ink-3">{k.prefix}…</div></div> },
            { key: 's', header: 'Scopes', render: (k: Any) => <span className="text-xs">{(k.scopes ?? []).join(', ')}</span> },
            { key: 'u', header: 'Last used', render: (k: Any) => (k.revoked_at ? <Badge>revoked</Badge> : ago(k.last_used_at)) },
            { key: 'a', header: '', align: 'right', render: (k: Any) => !k.revoked_at && <Button size="sm" variant="ghost" onClick={() => revoke.mutate(k.id)}>Revoke</Button> },
          ]} />}
        </Card>
        <Card title="Webhooks" subtitle="Signed with HMAC-SHA256; retried with exponential back-off" padded={false}>
          <div className="space-y-2 border-b border-line p-4">
            <Field label="Endpoint URL (https)"><Input value={hf.url} onChange={(e) => setHf({ ...hf, url: e.target.value })} placeholder="https://erp.example.com/fleetmatch" /></Field>
            <div className="scroll-thin flex max-h-28 flex-wrap gap-2 overflow-y-auto">{catalogue.map((ev) => { const name = typeof ev === 'string' ? ev : ev.type; return <label key={name} className="flex items-center gap-1 text-xs"><input type="checkbox" checked={hf.events.includes(name)} onChange={(e) => setHf({ ...hf, events: e.target.checked ? [...hf.events, name] : hf.events.filter((x) => x !== name) })} />{name}</label>; })}</div>
            <Button icon={<Webhook size={14} />} onClick={() => createHook.mutate(undefined)} disabled={!/^https?:\/\//.test(hf.url) || !hf.events.length} loading={createHook.isPending}>Add endpoint</Button>
          </div>
          {hooks.isLoading ? <Loading /> : <Table rows={hooks.data?.endpoints ?? []} dense empty={<Empty title="No endpoints" />} columns={[
            { key: 'u', header: 'Endpoint', render: (h: Any) => <div><div className="max-w-xs truncate font-mono text-xs">{h.url}</div><div className="text-xs text-ink-3">{(h.events ?? []).length} events</div></div> },
            { key: 's', header: 'Status', render: (h: Any) => <Badge tone={h.active ? (h.failure_count ? 'warn' : 'good') : 'neutral'}>{h.active ? (h.failure_count ? `${h.failure_count} failures` : 'active') : 'disabled'}</Badge> },
            { key: 'a', header: '', align: 'right', render: (h: Any) => h.active && <Button size="sm" variant="ghost" onClick={() => disableHook.mutate(h.id)}>Disable</Button> },
          ]} />}
        </Card>
      </div>
      <Card title="Recent deliveries" padded={false}>
        <Table rows={hooks.data?.deliveries ?? []} dense empty={<Empty title="No deliveries yet" />} columns={[
          { key: 'e', header: 'Event', render: (d: Any) => <span className="font-mono text-xs">{d.event_type}</span> },
          { key: 's', header: 'Status', render: (d: Any) => <Badge tone={d.status === 'DELIVERED' ? 'good' : d.status === 'FAILED' || d.status === 'DEAD' ? 'bad' : 'neutral'}>{d.status.toLowerCase()}</Badge> },
          { key: 'r', header: 'Response', render: (d: Any) => (d.response_status ? `${d.response_status} · ${d.response_ms} ms` : d.last_error ?? '—') },
          { key: 'n', header: 'Attempts', align: 'right', render: (d: Any) => d.attempts },
          { key: 'w', header: 'Created', render: (d: Any) => dateTime(d.created_at) },
        ]} />
      </Card>
      <Modal open={!!newKey} onClose={() => setNewKey(null)} title="Your new API key" footer={<Button onClick={() => setNewKey(null)}>I've stored it</Button>}>
        <Callout tone="warn">This is the only time the full key is shown. Store it in your secrets manager.</Callout>
        <div className="mt-3 flex items-center gap-2 rounded-lg bg-slate-50 p-3"><code className="flex-1 break-all text-xs">{newKey?.key ?? newKey?.token}</code><Button size="sm" variant="secondary" icon={<Copy size={13} />} onClick={() => copy(newKey?.key ?? newKey?.token ?? '')}>Copy</Button></div>
      </Modal>
      <Modal open={!!secret} onClose={() => setSecret(null)} title="Webhook signing secret" footer={<Button onClick={() => setSecret(null)}>Done</Button>}>
        <p className="mb-3 text-sm text-ink-2">{secret?.note}</p>
        {secret?.secret && <div className="flex items-center gap-2 rounded-lg bg-slate-50 p-3"><code className="flex-1 break-all text-xs">{secret.secret}</code><Button size="sm" variant="secondary" icon={<Copy size={13} />} onClick={() => copy(secret.secret)}>Copy</Button></div>}
      </Modal>
    </div>
  );
}

// ---------------------------------------------------------------- privacy (DPDP Act 2023)
const PURPOSES: Record<string, string> = { LOCATION_TRACKING: 'Live location during active trips', MARKETING: 'Offers and product news', FAMILY_CONNECT: 'Sharing trip status with family', ANALYTICS: 'Product analytics' };

function PrivacyTab() {
  const { me } = useAuth();
  const toast = useToast();
  const q = useQuery({ queryKey: ['consents'], queryFn: () => api.get<Any[]>('/api/v1/privacy/consents') });
  const [erase, setErase] = useState(false);
  const [reason, setReason] = useState('');
  const toggle = useAction((a: { purpose: string; granted: boolean }) => api.post('/api/v1/privacy/consents', { ...a, noticeVersion: 'dpdp-v1', locale: me?.user.locale ?? 'en' }), { success: 'Consent updated', invalidate: [['consents']] });
  const erasure = useAction(() => api.post<Any>('/api/v1/privacy/erasure', { reason: reason || undefined }), { onSuccess: () => { toast.success('Your personal data was erased. You will be signed out.'); setTimeout(() => (window.location.href = '/login'), 1500); } });
  const download = async () => {
    try {
      const data = await api.get('/api/v1/privacy/export');
      const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = 'fleetmatch-my-data.json';
      a.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      toast.error(e);
    }
  };
  const granted = (p: string) => (q.data ?? []).find((c) => c.purpose === p)?.granted ?? false;
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <Card title="Consents" subtitle="Under the Digital Personal Data Protection Act 2023 you can withdraw consent at any time" padded={false}>
        {q.isLoading ? <Loading /> : (
          <ul className="divide-y divide-line">
            {Object.entries(PURPOSES).map(([p, label]) => (
              <li key={p} className="flex items-center justify-between gap-3 px-4 py-3 text-sm">
                <span>{label}</span>
                <Button size="sm" variant={granted(p) ? 'success' : 'secondary'} onClick={() => toggle.mutate({ purpose: p, granted: !granted(p) })}>{granted(p) ? 'Allowed' : 'Not allowed'}</Button>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <div className="space-y-4">
        <Card title="Your data">
          <p className="mb-3 text-sm text-ink-2">Download a copy of the personal data FleetMatch holds about you, decrypted, with your consent history.</p>
          <Button variant="secondary" icon={<Download size={15} />} onClick={() => void download()}>Download my data</Button>
        </Card>
        <Card title="Erase my personal data">
          <p className="mb-3 text-sm text-ink-2">Your personal details are destroyed by deleting their encryption keys. Tax records the law requires us to keep for 72 months (CGST s.36) stay in pseudonymised form. Erasure waits until your active trips, disputes and evidence reviews are closed.</p>
          <Button variant="danger" onClick={() => setErase(true)}>Request erasure</Button>
        </Card>
      </div>
      <Modal open={erase} onClose={() => setErase(false)} title="Erase your personal data?" footer={<><Button variant="secondary" onClick={() => setErase(false)}>Cancel</Button><Button variant="danger" onClick={() => erasure.mutate(undefined)} loading={erasure.isPending}>Erase permanently</Button></>}>
        <Callout tone="bad" title="This cannot be undone">You will lose access to this login. Your organisation keeps its business records.</Callout>
        <Field label="Reason (optional)" className="mt-3"><Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      </Modal>
    </div>
  );
}

// ---------------------------------------------------------------- activity
function ActivityTab() {
  const q = useQuery({ queryKey: ['org-audit'], queryFn: () => api.get<Any[]>('/api/v1/org/audit?limit=200') });
  if (q.isLoading) return <Loading />;
  return (
    <Card title="Activity in your organisation" subtitle="Tamper-evident: each entry is hash-chained to the one before" padded={false}>
      <Table rows={q.data ?? []} dense empty={<Empty title="No activity yet" />} columns={[
        { key: 'w', header: 'When', render: (e: Any) => dateTime(e.at) },
        { key: 'a', header: 'Action', render: (e: Any) => <span className="font-mono text-xs">{e.action}</span> },
        { key: 's', header: 'Summary', render: (e: Any) => <span className="text-xs">{e.summary ?? (e.entity_type ? `${e.entity_type}` : '')}</span> },
        { key: 'h', header: 'Hash', render: (e: Any) => <span className="font-mono text-[11px] text-ink-3">{String(e.hash).slice(0, 10)}…</span> },
      ]} />
    </Card>
  );
}
