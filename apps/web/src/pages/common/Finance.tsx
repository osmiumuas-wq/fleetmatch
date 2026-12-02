import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Banknote, Download, Landmark, Lock, Receipt, Wallet } from 'lucide-react';
import { api } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useAction } from '../../lib/hooks';
import { dateOnly, dateTime, money, titleCase } from '../../lib/format';
import { Badge, Button, Callout, Card, Countdown, Empty, Field, Grid, Input, Loading, Modal, Page, Stat, StatePill, Table, Tabs } from '../../components/ui';

type Any = Record<string, any>;

export default function Finance() {
  const { me, can } = useAuth();
  const [tab, setTab] = useState('overview');
  const [bank, setBank] = useState(false);
  const s = useQuery({ queryKey: ['finance-summary'], queryFn: () => api.get<Any>('/api/v1/finance/summary') });
  const inv = useQuery({ queryKey: ['invoices'], queryFn: () => api.get<Any[]>('/api/v1/invoices?limit=200'), enabled: tab === 'invoices' || tab === 'overview' });
  const pay = useQuery({ queryKey: ['payouts'], queryFn: () => api.get<Any[]>('/api/v1/payouts'), enabled: tab === 'payouts' || tab === 'overview' });
  const st = useQuery({ queryKey: ['statement'], queryFn: () => api.get<Any[]>('/api/v1/ledger/statement'), enabled: tab === 'ledger' });
  if (s.isLoading) return <Loading />;
  const d = s.data!;
  const payer = me?.org.type === 'SHIPPER';
  const pending = (d.payeeAccounts as Any[]).find((p) => p.status === 'COOLDOWN');
  return (
    <Page title={payer ? 'Invoices & payments' : 'Payouts & invoices'} subtitle="Every rupee is a balanced, immutable ledger entry — reconciled hourly against the escrow bank statement." actions={<a href="/api/v1/invoices/export.csv"><Button variant="secondary" icon={<Download size={15} />}>Export invoices (CSV)</Button></a>}>
      {pending && <div className="mb-4"><Callout tone="warn" title="Payout bank account change in cool-down" icon={<Lock size={18} />}>For your protection, payouts to the new account ({pending.bank_name} ••{pending.account_last4}) unlock in <Countdown to={pending.cooldown_until} /> after FleetMatch approval. Didn't make this change? Contact support immediately.</Callout></div>}
      <Grid cols={4}>
        {payer ? <>
          <Stat label="Freight spend this month" value={money(d.invoices.freight_spend_month, { compact: true })} icon={<Receipt size={16} />} />
          <Stat label="Open invoices" value={d.invoices.payable_count} hint={money(d.invoices.payable_minor)} icon={<Wallet size={16} />} />
          <Stat label="Escrow held for your trips" value="Protected" hint="Released only after proof of delivery + 3-way audit" icon={<Landmark size={16} />} tone="good" />
          <Stat label="Refunds" value={money(d.payouts.paid_month, { compact: true })} hint="Returned to source this month" icon={<Banknote size={16} />} />
        </> : <>
          <Stat label="Paid this month" value={money(d.payouts.paid_month, { compact: true })} icon={<Banknote size={16} />} tone="good" />
          <Stat label="In flight" value={money(d.payouts.in_flight, { compact: true })} hint="Settled, queued for bank transfer" icon={<Wallet size={16} />} tone="brand" />
          <Stat label="On hold" value={money(d.payouts.on_hold, { compact: true })} hint={(d.holds as Any[]).map((h) => titleCase(h.hold_reason)).join(', ') || 'Nothing held'} icon={<Lock size={16} />} tone={d.payouts.on_hold_count ? 'warn' : 'neutral'} />
          <Stat label="TDS deducted (12 mo)" value={money(d.invoices.tds_deducted_year, { compact: true })} hint="Income-tax Act 2025 s.393/397" icon={<Receipt size={16} />} />
        </>}
      </Grid>
      <div className="mt-4">
        <Tabs value={tab} onChange={setTab} tabs={[{ value: 'overview', label: 'Overview' }, { value: 'invoices', label: 'Invoices' }, { value: 'payouts', label: payer ? 'Refunds' : 'Payouts' }, { value: 'ledger', label: 'Ledger statement' }, { value: 'bank', label: 'Bank accounts' }]} />
        {tab === 'overview' && (
          <div className="grid gap-4 xl:grid-cols-2">
            <Card title="Your ledger accounts" subtitle="Balances by custody track (escrow, off-escrow, advances, marketplace)" padded={false}>
              <Table rows={d.accounts} empty={<Empty title="No balances yet" />} columns={[{ key: 'n', header: 'Account', render: (a: Any) => <div><div className="font-medium">{a.name}</div><div className="font-mono text-[11px] text-ink-3">{a.code.replace(/[0-9a-f-]{36}/, '…')}</div></div> }, { key: 't', header: 'Track', render: (a: Any) => <Badge>{titleCase(a.track)}</Badge> }, { key: 'b', header: 'Balance', align: 'right', render: (a: Any) => money(a.balance_minor) }]} />
            </Card>
            <Card title="Recent invoices" padded={false}>
              <InvoiceTable rows={(inv.data ?? []).slice(0, 8)} />
            </Card>
          </div>
        )}
        {tab === 'invoices' && <Card padded={false}>{inv.isLoading ? <Loading /> : <InvoiceTable rows={inv.data ?? []} />}</Card>}
        {tab === 'payouts' && (
          <Card padded={false}>
            {pay.isLoading ? <Loading /> : <Table rows={pay.data ?? []} empty={<Empty title="No payouts yet" />} columns={[{ key: 't', header: 'Trip', render: (p: Any) => p.trip_ref ?? '—' }, { key: 'k', header: 'Track', render: (p: Any) => <Badge>{titleCase(p.track)}</Badge> }, { key: 'a', header: 'Amount', align: 'right', render: (p: Any) => money(p.amount_minor) }, { key: 's', header: 'Status', render: (p: Any) => <div><StatePill state={p.status} />{p.hold_reason && <div className="mt-0.5 text-xs text-amber-700">{titleCase(p.hold_reason)}</div>}</div> }, { key: 'u', header: 'UTR', render: (p: Any) => <span className="font-mono text-xs">{p.utr ?? '—'}</span> }, { key: 'd', header: 'Paid', render: (p: Any) => dateTime(p.paid_at) }]} />}
          </Card>
        )}
        {tab === 'ledger' && (
          <Card padded={false} subtitle="Postings to your accounts. Debits and credits always balance within an entry; corrections are reversing entries, never edits." title="Statement">
            {st.isLoading ? <Loading /> : <Table rows={st.data ?? []} empty={<Empty title="No postings yet" />} dense columns={[{ key: 'd', header: 'Date', render: (p: Any) => dateTime(p.created_at) }, { key: 'a', header: 'Account', render: (p: Any) => p.name }, { key: 'x', header: 'Description', render: (p: Any) => p.description }, { key: 't', header: 'Trip', render: (p: Any) => p.trip_ref ?? '—' }, { key: 'dr', header: 'Debit', align: 'right', render: (p: Any) => (p.direction === 'D' ? money(p.amount_minor) : '') }, { key: 'cr', header: 'Credit', align: 'right', render: (p: Any) => (p.direction === 'C' ? money(p.amount_minor) : '') }]} />}
          </Card>
        )}
        {tab === 'bank' && (
          <Card title="Payout bank accounts" subtitle="Any change triggers a 48-hour cool-down, a penny-drop name check and FleetMatch approval before payouts resume (business-e-mail-compromise defence)" action={can('finance:bank') && <Button size="sm" onClick={() => setBank(true)}>Change bank account</Button>} padded={false}>
            <Table rows={d.payeeAccounts} empty={<Empty title="No bank account yet" body="Add one to receive payouts." />} columns={[{ key: 'h', header: 'Holder', render: (p: Any) => p.holder_name }, { key: 'b', header: 'Account', render: (p: Any) => `${p.bank_name ?? p.ifsc} ••${p.account_last4}` }, { key: 'p', header: 'Penny drop', render: (p: Any) => <StatePill state={p.penny_drop_status === 'VERIFIED' ? 'ACTIVE' : 'BLOCKED'} label={`${titleCase(p.penny_drop_status)}${p.name_match_score ? ` · ${p.name_match_score}%` : ''}`} /> }, { key: 's', header: 'Status', render: (p: Any) => <StatePill state={p.status} /> }, { key: 'c', header: 'Cool-down until', render: (p: Any) => dateTime(p.cooldown_until) }, { key: 'a', header: 'Approved', render: (p: Any) => dateOnly(p.approved_at) }]} />
          </Card>
        )}
      </div>
      <BankModal open={bank} onClose={() => setBank(false)} />
    </Page>
  );
}

function InvoiceTable({ rows }: { rows: Any[] }) {
  return (
    <Table rows={rows} empty={<Empty title="No invoices yet" />} columns={[
      { key: 'n', header: 'Invoice', render: (i: Any) => <div><div className="font-medium">{i.number}</div><div className="text-xs text-ink-3">{titleCase(i.kind)} · {i.direction === 'ISSUED' ? 'issued' : 'received'}</div></div> },
      { key: 't', header: 'Trip', render: (i: Any) => i.trip_ref ?? '—' },
      { key: 'g', header: 'GST', render: (i: Any) => <span className="text-xs">{i.gst_regime.replace(/_/g, ' ')}{i.reverse_charge ? ' · RCM' : ''}</span> },
      { key: 'x', header: 'Taxable', align: 'right', render: (i: Any) => money(i.taxable_minor) },
      { key: 'v', header: 'Total', align: 'right', render: (i: Any) => money(i.total_minor) },
      { key: 's', header: 'Status', render: (i: Any) => <StatePill state={i.status} /> },
      { key: 'p', header: '', align: 'right', render: (i: Any) => i.trip_id && <a className="text-xs font-medium text-brand hover:underline" href={`/api/v1/trips/${i.trip_id}/documents/invoice?invoiceId=${i.id}`} target="_blank" rel="noreferrer">PDF</a> },
    ]} />
  );
}

function BankModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const [f, setF] = useState({ holderName: '', bankName: '', ifsc: '', accountNumber: '' });
  const act = useAction(() => api.post<Any>('/api/v1/payee-accounts', f), { success: (r: Any) => `Account added · penny drop ${r.pennyDrop.toLowerCase()} · payouts resume after the 48-hour cool-down and approval`, invalidate: [['finance-summary']], onSuccess: onClose });
  return (
    <Modal open={open} onClose={onClose} title="Change payout bank account" footer={<Button onClick={() => act.mutate(undefined)} loading={act.isPending}>Add account</Button>}>
      <Callout tone="warn" title="Payouts pause for 48 hours">This protects you if someone gains access to your account and tries to redirect your money. Everyone on your team with finance access is notified.</Callout>
      <div className="mt-4 grid gap-3 sm:grid-cols-2">
        <Field label="Account holder name"><Input value={f.holderName} onChange={(e) => setF({ ...f, holderName: e.target.value })} /></Field>
        <Field label="Bank"><Input value={f.bankName} onChange={(e) => setF({ ...f, bankName: e.target.value })} /></Field>
        <Field label="IFSC"><Input value={f.ifsc} onChange={(e) => setF({ ...f, ifsc: e.target.value.toUpperCase() })} maxLength={11} /></Field>
        <Field label="Account number"><Input value={f.accountNumber} onChange={(e) => setF({ ...f, accountNumber: e.target.value.replace(/\D/g, '') })} inputMode="numeric" /></Field>
      </div>
    </Modal>
  );
}
