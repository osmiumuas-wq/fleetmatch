import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { CalendarClock, FileWarning, Gavel, RefreshCw, ShieldCheck, Siren } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction } from '../../lib/hooks';
import { ago, dateOnly, dateTime, money, titleCase } from '../../lib/format';
import { Badge, Button, Card, Empty, Field, Grid, Input, Loading, Modal, Page, Stat, Table, Tabs } from '../../components/ui';
import { RegulatoryFeed } from '../common/PaperworkHub';

type Any = Record<string, any>;

export default function ComplianceCenter() {
  const { can } = useAuth();
  const [tab, setTab] = useState('renewals');
  const [pay, setPay] = useState<Any | null>(null);
  const r = useQuery({ queryKey: ['renewals'], queryFn: () => api.get<Any>('/api/v1/compliance/renewals') });
  const c = useQuery({ queryKey: ['challans'], queryFn: () => api.get<Any>('/api/v1/challans') });
  const manage = can('fleet:manage') || can('finance:manage');
  const sync = useAction(() => api.post<Any>('/api/v1/challans/sync'), { success: (x: Any) => (x.unavailable ? 'Parivahan is not responding — showing the last sync' : `Synced ${x.vehicles} trucks · ${x.upserted} new challan(s)`), invalidate: [['challans']] });
  const act = useAction((a: { id: string; action: string }) => api.post(`/api/v1/challans/${a.id}/action`, { action: a.action }), { success: 'Challan updated', invalidate: [['challans']] });
  if (r.isLoading || c.isLoading) return <Loading />;
  const due = (r.data?.due ?? []) as Any[];
  const missing = (r.data?.missing ?? []) as Any[];
  const st = c.data?.stats ?? {};
  return (
    <Page title="Compliance & papers" subtitle="Renew before anything expires, track every traffic fine, and stay ahead of rule changes." actions={manage && <Button variant="secondary" icon={<RefreshCw size={15} />} onClick={() => sync.mutate(undefined)} loading={sync.isPending}>Sync e-challans</Button>}>
      <Grid cols={4}>
        <Stat label="Expired" value={due.filter((d) => d.status === 'EXPIRED').length} icon={<FileWarning size={16} />} tone={due.some((d) => d.status === 'EXPIRED') ? 'bad' : 'good'} hint="Expired papers block dispatch" />
        <Stat label="Due in 60 days" value={due.filter((d) => d.status !== 'EXPIRED').length} icon={<CalendarClock size={16} />} tone="warn" />
        <Stat label="Pending e-challans" value={st.pending ?? 0} hint={money(st.outstanding)} icon={<Gavel size={16} />} tone={st.pending ? 'warn' : 'good'} />
        <Stat label="In virtual court" value={st.court ?? 0} icon={<Siren size={16} />} tone={st.court ? 'bad' : 'neutral'} />
      </Grid>
      <div className="mt-4">
        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'renewals', label: 'Renewals', count: due.length }, { value: 'missing', label: 'Missing papers', count: missing.length }, { value: 'challans', label: 'E-challans', count: (c.data?.challans ?? []).length }, { value: 'rules', label: 'Rule changes' }]} />
        {tab === 'renewals' && (
          <Card padded={false}>
            <Table rows={due} empty={<Empty icon={<ShieldCheck />} title="Nothing due in the next 60 days" />} columns={[
              { key: 's', header: 'Truck / driver', render: (d: Any) => <div><div className="font-medium">{d.subject}</div><div className="text-xs text-ink-3">{titleCase(d.subjectType)}</div></div> },
              { key: 't', header: 'Paper', render: (d: Any) => titleCase(d.type.replace(/^(VEHICLE|DRIVER|ORG)_/, '')) },
              { key: 'v', header: 'Valid to', render: (d: Any) => dateOnly(d.validTo) },
              { key: 'l', header: 'Left', render: (d: Any) => <Badge tone={d.status === 'EXPIRED' ? 'bad' : d.status === 'URGENT' ? 'serious' : 'warn'}>{d.daysLeft < 0 ? `expired ${-d.daysLeft} d ago` : `${d.daysLeft} d`}</Badge> },
              { key: 'g', header: 'How to renew', render: (d: Any) => <span className="text-xs text-ink-2">{d.guide}</span> },
            ]} />
          </Card>
        )}
        {tab === 'missing' && (
          <Card padded={false} subtitle="Upload these from Fleet & drivers so dispatch and fitness checks pass">
            <Table rows={missing} empty={<Empty icon={<ShieldCheck />} title="Every truck and driver has its core papers" />} columns={[
              { key: 's', header: 'Truck / driver', render: (d: Any) => d.subject },
              { key: 't', header: 'Missing', render: (d: Any) => <Badge tone="warn">{titleCase(d.type.replace(/^(VEHICLE|DRIVER)_/, ''))}</Badge> },
              { key: 'g', header: 'Where to get it', render: (d: Any) => <span className="text-xs text-ink-2">{d.guide}</span> },
            ]} />
          </Card>
        )}
        {tab === 'challans' && (
          <Card padded={false} subtitle={`Matched to the trip and driver who had the truck at the time · last sync ${st.last_sync ? ago(st.last_sync) : 'never'}`}>
            <Table rows={c.data?.challans ?? []} empty={<Empty icon={<Gavel />} title="No e-challans on your trucks" />} columns={[
              { key: 'w', header: 'Issued', render: (x: Any) => <div><div>{dateTime(x.issued_at)}</div><div className="text-xs text-ink-3">{x.place}, {x.state}</div></div> },
              { key: 'v', header: 'Truck', render: (x: Any) => x.registration_no },
              { key: 'o', header: 'Offence', render: (x: Any) => <div><div className="text-sm">{x.offence}</div><div className="text-xs text-ink-3">{x.section} · {x.challan_no}</div></div> },
              { key: 'd', header: 'Who had the truck', render: (x: Any) => <span className="text-xs">{x.attribution}{x.recover_from_driver ? ' · recover from driver' : ''}</span> },
              { key: 'a', header: 'Fine', align: 'right', render: (x: Any) => money(x.amount_minor) },
              { key: 's', header: 'Status', render: (x: Any) => <Badge tone={x.status === 'PAID' || x.status === 'DISMISSED' ? 'good' : x.status === 'VIRTUAL_COURT' ? 'bad' : x.status === 'CONTESTED' ? 'info' : 'warn'}>{titleCase(x.status)}</Badge> },
              {
                key: 'x', header: '', align: 'right', render: (x: Any) => manage && ['PENDING', 'VIRTUAL_COURT'].includes(x.status) && (
                  <span className="flex justify-end gap-1">
                    <Button size="sm" variant="secondary" onClick={() => setPay(x)}>Mark paid</Button>
                    <Button size="sm" variant="ghost" onClick={() => act.mutate({ id: x.id, action: 'CONTEST' })}>Contest</Button>
                    {x.driver_id && !x.recover_from_driver && <Button size="sm" variant="ghost" onClick={() => act.mutate({ id: x.id, action: 'RECOVER_FROM_DRIVER' })}>Recover</Button>}
                  </span>
                ),
              },
            ]} />
          </Card>
        )}
        {tab === 'rules' && <RegulatoryFeed />}
      </div>
      <PayModal challan={pay} onClose={() => setPay(null)} />
    </Page>
  );
}

function PayModal({ challan, onClose }: { challan: Any | null; onClose: () => void }) {
  const [refNo, setRefNo] = useState('');
  const act = useAction(() => api.post(`/api/v1/challans/${challan!.id}/action`, { action: 'PAY', paidRef: refNo }), { success: 'Recorded as paid', invalidate: [['challans']], onSuccess: () => { setRefNo(''); onClose(); } });
  return (
    <Modal open={!!challan} onClose={onClose} title={`Pay challan ${challan?.challan_no ?? ''}`} footer={<Button onClick={() => act.mutate(undefined)} disabled={refNo.length < 4} loading={act.isPending}>Record payment</Button>}>
      <p className="mb-3 text-sm text-ink-2">Pay {money(challan?.amount_minor)} on the official e-challan portal (echallan.parivahan.gov.in), then enter the payment reference here.</p>
      <Field label="Payment reference"><Input value={refNo} onChange={(e) => setRefNo(e.target.value)} /></Field>
    </Modal>
  );
}
