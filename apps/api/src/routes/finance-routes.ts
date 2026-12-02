// Financial Network API: invoices, statements, payouts, payee accounts (BEC lock), disputes, claims,
// insurance, reconciliation and treasury actions.

import type { App } from '../lib/http.ts';
import { Type as T } from 'typebox';
import { DISPUTE_TYPES, ref } from '@fleetmatch/shared';
import { auth, IdParams, Paging, paging, sendCsv } from '../lib/http.ts';
import { forbidden, notFound } from '../lib/errors.ts';
import { requirePerm, tenantOf } from '../platform/actor.ts';
import { audit } from '../platform/audit.ts';
import { notifyOrg } from '../platform/notify.ts';
import { S } from '../platform/services.ts';
import { addPayeeAccount, approvePayee, processPayouts, reconStatus, resolveDispute, runReconciliation, sweepCommission } from '../modules/settlement.ts';
import { insurancePremium } from '../modules/pricing.ts';
import { emit } from '../platform/events.ts';

export function registerFinanceRoutes(app: App) {
  const tags = ['Finance'];

  app.get('/api/v1/finance/summary', { schema: { tags } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'finance:view');
    return S.db.tx(tenantOf(actor), async (sql) => {
      const accounts = await sql.query(`SELECT code, name, track, kind, balance_minor FROM ledger.accounts WHERE org_id = $1 ORDER BY track, code`, [actor.orgId]);
      const invoices = await sql.one(
        `SELECT count(*) FILTER (WHERE status = 'ISSUED' AND recipient_org_id = $1)::int AS payable_count, coalesce(sum(total_minor) FILTER (WHERE status = 'ISSUED' AND recipient_org_id = $1), 0)::bigint AS payable_minor,
                count(*) FILTER (WHERE status = 'ISSUED' AND issuer_org_id = $1)::int AS receivable_count, coalesce(sum(total_minor) FILTER (WHERE status = 'ISSUED' AND issuer_org_id = $1), 0)::bigint AS receivable_minor,
                coalesce(sum(total_minor) FILTER (WHERE recipient_org_id = $1 AND kind = 'FREIGHT' AND issued_at > date_trunc('month', now())), 0)::bigint AS freight_spend_month,
                coalesce(sum(tds_minor) FILTER (WHERE issuer_org_id = $1 AND issued_at > now() - interval '365 days'), 0)::bigint AS tds_deducted_year
           FROM ledger.invoices`,
        [actor.orgId],
      );
      const payouts = await sql.one(
        `SELECT coalesce(sum(amount_minor) FILTER (WHERE status = 'PAID' AND paid_at > date_trunc('month', now())), 0)::bigint AS paid_month,
                coalesce(sum(amount_minor) FILTER (WHERE status IN ('PENDING','BATCHED')), 0)::bigint AS in_flight,
                coalesce(sum(amount_minor) FILTER (WHERE status = 'ON_HOLD'), 0)::bigint AS on_hold, count(*) FILTER (WHERE status = 'ON_HOLD')::int AS on_hold_count
           FROM ledger.payouts WHERE org_id = $1`,
        [actor.orgId],
      );
      const holds = await sql.query(`SELECT hold_reason, count(*)::int AS n, sum(amount_minor)::bigint AS amount FROM ledger.payouts WHERE org_id = $1 AND status = 'ON_HOLD' GROUP BY hold_reason`, [actor.orgId]);
      const payee = await sql.query(`SELECT id, holder_name, bank_name, ifsc, account_last4, vpa, status, penny_drop_status, name_match_score, cooldown_until, approved_at, is_primary, created_at FROM ledger.payee_accounts WHERE org_id = $1 ORDER BY created_at DESC`, [actor.orgId]);
      return { accounts, invoices, payouts, holds, payeeAccounts: payee };
    });
  });

  app.get('/api/v1/invoices', { schema: { tags, querystring: Paging } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'finance:view');
    const { limit, offset } = paging(req.query);
    return S.db.tx(tenantOf(actor), (sql) =>
      sql.query(
        `SELECT i.id, i.number, i.kind, i.trip_id, i.issuer_org_id, i.recipient_org_id, i.taxable_minor, i.gst_regime, i.igst_minor, i.cgst_minor, i.sgst_minor, i.total_minor, i.tds_section, i.tds_minor, i.reverse_charge, i.status, i.issued_at, i.due_at, i.paid_at, t.ref AS trip_ref,
                CASE WHEN i.issuer_org_id = $1 THEN 'ISSUED' ELSE 'RECEIVED' END AS direction
           FROM ledger.invoices i LEFT JOIN exec.trips t ON t.id = i.trip_id
          WHERE ($2::text IS NULL OR i.status = $2) ORDER BY i.issued_at DESC LIMIT $3 OFFSET $4`,
        [actor.orgId, req.query.status ?? null, limit, offset],
      ),
    );
  });

  app.get('/api/v1/invoices/export.csv', { schema: { tags } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'finance:view');
    const rows = await S.db.tx(tenantOf(actor), (sql) => sql.query(`SELECT number, kind, issued_at, taxable_minor, igst_minor, cgst_minor, sgst_minor, total_minor, tds_section, tds_minor, gst_regime, reverse_charge, status FROM ledger.invoices ORDER BY issued_at DESC LIMIT 5000`));
    return sendCsv(reply, `fleetmatch-invoices-${new Date().toISOString().slice(0, 10)}.csv`, rows);
  });

  app.get('/api/v1/payouts', { schema: { tags } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'finance:view');
    return S.db.tx(tenantOf(actor), (sql) => sql.query(`SELECT p.id, p.trip_id, t.ref AS trip_ref, p.track, p.amount_minor, p.status, p.hold_reason, p.utr, p.created_at, p.paid_at FROM ledger.payouts p LEFT JOIN exec.trips t ON t.id = p.trip_id ORDER BY p.created_at DESC LIMIT 200`));
  });

  app.get('/api/v1/ledger/statement', { schema: { tags, querystring: T.Object({ code: T.Optional(T.String()) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'finance:view');
    return S.db.tx(tenantOf(actor), (sql) =>
      sql.query(
        `SELECT p.created_at, a.code, a.name, p.track, p.direction, p.amount_minor, p.description, t.ref AS trip_ref FROM ledger.postings p JOIN ledger.accounts a ON a.id = p.account_id LEFT JOIN exec.trips t ON t.id = p.trip_id
          WHERE ($1::text IS NULL OR a.code = $1) ORDER BY p.created_at DESC LIMIT 300`,
        [req.query.code ?? null],
      ),
    );
  });

  // Payee bank account change: 48 h cool-down + penny-drop + Ops approval before payouts resume (P4, BEC defence).
  app.post('/api/v1/payee-accounts', { schema: { tags, body: T.Object({ holderName: T.String({ minLength: 3, maxLength: 120 }), bankName: T.Optional(T.String({ maxLength: 80 })), ifsc: T.String({ pattern: '^[A-Za-z]{4}0[A-Za-z0-9]{6}$' }), accountNumber: T.String({ pattern: '^[0-9]{9,18}$' }), vpa: T.Optional(T.String({ maxLength: 60 })) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'finance:bank');
    const created = await S.db.system((sql) => addPayeeAccount(sql, actor, req.body));
    const pd = await S.adapters.payments.pennyDrop(created.penny);
    await S.db.system((sql) => sql.query(`UPDATE ledger.payee_accounts SET penny_drop_status = $2, penny_drop_name = $3, name_match_score = $4 WHERE id = $1`, [created.id, pd.status, pd.nameAtBank ?? null, pd.score ?? null]));
    return reply.status(201).send({ id: created.id, cooldownUntil: created.cooldownUntil, pennyDrop: pd.status, nameMatchScore: pd.score ?? null });
  });

  // ---------------------------------------------------------------- disputes
  app.get('/api/v1/disputes', { schema: { tags: ['Disputes'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'dispute:raise', 'ops:disputes');
    return S.db.tx(tenantOf(actor), (sql) =>
      sql.query(`SELECT d.*, t.ref AS trip_ref, ro.name AS raised_by_name, ao.name AS against_name FROM risk.disputes d JOIN exec.trips t ON t.id = d.trip_id JOIN core.orgs ro ON ro.id = d.raised_by_org_id JOIN core.orgs ao ON ao.id = d.against_org_id ORDER BY d.created_at DESC LIMIT 200`),
    );
  });
  app.get('/api/v1/disputes/:id', { schema: { tags: ['Disputes'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'dispute:raise', 'ops:disputes');
    return S.db.tx(tenantOf(actor), async (sql) => {
      const d = await sql.maybe(`SELECT d.*, t.ref AS trip_ref, t.state AS trip_state, t.pod_grade, t.delivery_outcome FROM risk.disputes d JOIN exec.trips t ON t.id = d.trip_id WHERE d.id = $1`, [req.params.id]);
      if (!d) throw notFound('Dispute');
      const messages = await sql.query(`SELECT m.id, m.author_org_id, m.body, m.file_ids, m.internal, m.created_at, o.name AS author_org FROM risk.dispute_messages m JOIN core.orgs o ON o.id = m.author_org_id WHERE m.dispute_id = $1 ORDER BY m.created_at`, [req.params.id]);
      const evidence = await sql.query(`SELECT id, event_type, grade, ack_state, quarantine_reason, created_utc, media_file_id, source FROM exec.evidence WHERE trip_id = $1 ORDER BY received_at`, [d.trip_id]);
      return { ...d, messages, evidence };
    });
  });
  app.post('/api/v1/disputes/:id/messages', { schema: { tags: ['Disputes'], params: IdParams, body: T.Object({ body: T.String({ minLength: 2, maxLength: 2000 }), fileIds: T.Optional(T.Array(T.String({ format: 'uuid' }), { maxItems: 10 })), internal: T.Optional(T.Boolean()) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'dispute:raise', 'ops:disputes');
    await S.db.system(async (sql) => {
      const d = await sql.maybe<{ raised_by_org_id: string; against_org_id: string; status: string; ref: string }>(`SELECT raised_by_org_id, against_org_id, status, ref FROM risk.disputes WHERE id = $1`, [req.params.id]);
      if (!d || (!actor.isPlatform && ![d.raised_by_org_id, d.against_org_id].includes(actor.orgId))) throw notFound('Dispute');
      if (req.body.internal && !actor.isPlatform) throw forbidden('Only operations can add internal notes');
      await sql.query(`INSERT INTO risk.dispute_messages (dispute_id, raised_by_org_id, against_org_id, author_org_id, author_user_id, body, file_ids, internal) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [req.params.id, d.raised_by_org_id, d.against_org_id, actor.orgId, actor.userId, req.body.body, req.body.fileIds ?? [], req.body.internal ?? false]);
      if (d.status === 'OPEN' && actor.isPlatform) await sql.query(`UPDATE risk.disputes SET status = 'UNDER_REVIEW', updated_at = now() WHERE id = $1`, [req.params.id]);
      if (!req.body.internal) for (const org of [d.raised_by_org_id, d.against_org_id].filter((o) => o !== actor.orgId)) await notifyOrg(sql, org, { template: 'dispute.message', title: `New message on dispute ${d.ref}`, body: req.body.body.slice(0, 140), severity: 'INFO', link: `/disputes/${req.params.id}` });
    });
    return reply.status(201).send({ ok: true });
  });
  app.post('/api/v1/disputes/:id/resolve', { schema: { tags: ['Disputes'], params: IdParams, body: T.Object({ outcome: T.Union([T.Literal('IN_FAVOUR_RAISER'), T.Literal('IN_FAVOUR_RESPONDENT'), T.Literal('SPLIT'), T.Literal('REJECTED')]), amountMinor: T.Optional(T.Integer({ minimum: 0 })), note: T.String({ minLength: 5, maxLength: 1000 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:disputes');
    return S.db.system((sql) => resolveDispute(sql, actor, req.params.id, req.body));
  });
  app.post('/api/v1/disputes/:id/withdraw', { schema: { tags: ['Disputes'], params: IdParams } }, async (req) => {
    const actor = auth(req);
    await S.db.system(async (sql) => {
      const d = await sql.maybe<{ raised_by_org_id: string; trip_id: string }>(`UPDATE risk.disputes SET status = 'WITHDRAWN', updated_at = now(), resolved_at = now() WHERE id = $1 AND raised_by_org_id = $2 AND status IN ('OPEN','UNDER_REVIEW','AWAITING_INFO') RETURNING raised_by_org_id, trip_id`, [req.params.id, actor.orgId]);
      if (!d) throw notFound('Dispute');
      await sql.query(`UPDATE ledger.payouts SET status = 'PENDING', hold_reason = NULL WHERE trip_id = $1 AND status = 'ON_HOLD' AND hold_reason = 'DISPUTE_HOLD'`, [d.trip_id]);
      const { enqueue } = await import('../platform/jobs.ts');
      await enqueue(sql, 'settlement.reissue', { tripId: d.trip_id }, { dedupeKey: `reissue:${d.trip_id}` });
    });
    return { ok: true };
  });
  app.get('/api/v1/dispute-types', { schema: { tags: ['Disputes'] } }, async () => DISPUTE_TYPES);

  // ---------------------------------------------------------------- cargo insurance & claims (Cargo Protection Network)
  app.post('/api/v1/shipments/:id/insurance', { schema: { tags: ['Cargo protection'], params: IdParams } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'shipment:create');
    const r = await S.db.system(async (sql) => {
      const s = await sql.maybe<{ id: string; org_id: string; cargo_value_minor: number; cargo_type: string; pickup_from: Date; deliver_by: Date }>(`SELECT id, org_id, cargo_value_minor, cargo_type, pickup_from, deliver_by FROM freight.shipments WHERE id = $1`, [req.params.id]);
      if (!s || s.org_id !== actor.orgId) throw notFound('Shipment');
      const insurer = await sql.maybe<{ org_id: string }>(`SELECT org_id FROM market.service_points WHERE category = 'CARGO_INSURANCE' AND status = 'ACTIVE' AND verified ORDER BY rating_avg DESC NULLS LAST LIMIT 1`);
      const premium = insurancePremium(Number(s.cargo_value_minor), s.cargo_type);
      const policy = await sql.one(
        `INSERT INTO risk.insurance_policies (org_id, shipment_id, insurer_org_id, policy_no, sum_insured_minor, premium_minor, valid_from, valid_to) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id, policy_no, premium_minor, sum_insured_minor`,
        [actor.orgId, s.id, insurer?.org_id ?? null, ref('POL', 8), s.cargo_value_minor, premium, s.pickup_from, new Date(new Date(s.deliver_by).getTime() + 7 * 86400_000).toISOString()],
      );
      await sql.query(`UPDATE freight.shipments SET insurance_opted = true WHERE id = $1`, [s.id]);
      return policy;
    });
    return reply.status(201).send(r);
  });
  app.get('/api/v1/claims', { schema: { tags: ['Cargo protection'] } }, async (req) => {
    const actor = auth(req);
    return S.db.tx(tenantOf(actor), (sql) => sql.query(`SELECT c.*, t.ref AS trip_ref, p.policy_no FROM risk.claims c JOIN exec.trips t ON t.id = c.trip_id LEFT JOIN risk.insurance_policies p ON p.id = c.policy_id ORDER BY c.created_at DESC`));
  });
  app.post('/api/v1/trips/:id/claims', { schema: { tags: ['Cargo protection'], params: IdParams, body: T.Object({ type: T.Union([T.Literal('DAMAGE'), T.Literal('SHORTAGE'), T.Literal('THEFT'), T.Literal('LOSS'), T.Literal('DELAY')]), claimedMinor: T.Integer({ minimum: 100 }), description: T.String({ minLength: 10, maxLength: 2000 }) }) } }, async (req, reply) => {
    const actor = auth(req);
    requirePerm(actor, 'dispute:raise');
    const r = await S.db.system(async (sql) => {
      const t = await sql.maybe<{ id: string; shipment_id: string; shipper_org_id: string }>(`SELECT id, shipment_id, shipper_org_id FROM exec.trips WHERE id = $1`, [req.params.id]);
      if (!t || t.shipper_org_id !== actor.orgId) throw notFound('Trip');
      const policy = await sql.maybe<{ id: string; sum_insured_minor: number }>(`SELECT id, sum_insured_minor FROM risk.insurance_policies WHERE shipment_id = $1 AND status = 'ACTIVE'`, [t.shipment_id]);
      // Claims packet = chronological evidence chain (E0–E5) captured automatically.
      const evidence = await sql.query(`SELECT event_type, grade, ack_state, entry_hash, created_utc, media_file_id FROM exec.evidence WHERE trip_id = $1 ORDER BY received_at`, [t.id]);
      const c = await sql.one<{ id: string; ref: string }>(`INSERT INTO risk.claims (ref, org_id, trip_id, shipment_id, policy_id, type, claimed_minor, description, evidence) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, ref`, [
        ref('CLM'), actor.orgId, t.id, t.shipment_id, policy?.id ?? null, req.body.type, Math.min(req.body.claimedMinor, Number(policy?.sum_insured_minor ?? req.body.claimedMinor)), req.body.description, JSON.stringify({ chain: evidence }),
      ]);
      await emit(sql, { type: 'claim.opened', aggregateType: 'claim', aggregateId: c.id, orgIds: [actor.orgId], payload: { claimId: c.id, tripId: t.id, insured: !!policy } });
      await notifyOrg(sql, S.platformOrgId, { template: 'claim.opened', title: `Claim ${c.ref} (${req.body.type})`, body: policy ? 'Insured shipment — packet sent to insurer' : 'Uninsured — handle as carrier liability dispute', severity: 'WARNING', link: '/ops/disputes' }, ['ADMIN', 'OPS', 'FINANCE']);
      return { ...c, insured: !!policy };
    });
    return reply.status(201).send(r);
  });
  app.post('/api/v1/claims/:id/decide', { schema: { tags: ['Cargo protection'], params: IdParams, body: T.Object({ status: T.Union([T.Literal('SURVEY'), T.Literal('APPROVED'), T.Literal('REJECTED'), T.Literal('SETTLED')]), approvedMinor: T.Optional(T.Integer({ minimum: 0 })), insurerRef: T.Optional(T.String({ maxLength: 60 })) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:disputes');
    await S.db.system(async (sql) => {
      const c = await sql.maybe<{ org_id: string; ref: string }>(`UPDATE risk.claims SET status = $2, approved_minor = coalesce($3, approved_minor), insurer_ref = coalesce($4, insurer_ref), updated_at = now() WHERE id = $1 RETURNING org_id, ref`, [req.params.id, req.body.status, req.body.approvedMinor ?? null, req.body.insurerRef ?? null]);
      if (!c) throw notFound('Claim');
      await notifyOrg(sql, c.org_id, { template: 'claim.update', title: `Claim ${c.ref}: ${req.body.status.toLowerCase()}`, body: req.body.approvedMinor ? `Approved ₹${Math.round(req.body.approvedMinor / 100).toLocaleString('en-IN')}` : 'Status updated', severity: req.body.status === 'REJECTED' ? 'WARNING' : 'INFO', link: '/claims' });
      await audit(sql, actor, { action: 'claim.decided', entityType: 'claim', entityId: req.params.id, orgId: c.org_id, data: req.body as Record<string, unknown> });
    });
    return { ok: true };
  });

  // ---------------------------------------------------------------- platform finance ops
  app.get('/api/v1/recon/status', { schema: { tags: ['Reconciliation'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:finance');
    return S.db.system((sql) => reconStatus(sql));
  });
  app.post('/api/v1/recon/run', { schema: { tags: ['Reconciliation'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:finance');
    return runReconciliation('MANUAL');
  });
  app.post('/api/v1/treasury/sweep-commission', { schema: { tags: ['Reconciliation'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:finance');
    return sweepCommission(actor);
  });
  app.post('/api/v1/payouts/run', { schema: { tags } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:finance');
    return { processed: await processPayouts() };
  });
  app.get('/api/v1/ops/finance', { schema: { tags: ['Ops'] } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:finance');
    return S.db.system(async (sql) => ({
      payees: await sql.query(`SELECT p.*, o.name AS org_name, o.type AS org_type FROM ledger.payee_accounts p JOIN core.orgs o ON o.id = p.org_id WHERE p.status IN ('COOLDOWN') ORDER BY p.created_at`),
      holds: await sql.query(`SELECT p.id, p.amount_minor, p.hold_reason, p.created_at, o.name AS org_name, t.ref AS trip_ref FROM ledger.payouts p JOIN core.orgs o ON o.id = p.org_id LEFT JOIN exec.trips t ON t.id = p.trip_id WHERE p.status = 'ON_HOLD' ORDER BY p.created_at`),
      tracks: await sql.query(`SELECT track, kind, sum(balance_minor)::bigint AS balance FROM ledger.accounts GROUP BY track, kind ORDER BY track, kind`),
      platform: await sql.query(`SELECT code, name, balance_minor FROM ledger.accounts WHERE org_id IS NULL ORDER BY track, code`),
      margins: await sql.one(`SELECT count(*)::int AS trips, coalesce(sum(shipper_price_minor), 0)::bigint AS gmv, coalesce(sum(platform_fee_minor), 0)::bigint AS fees, coalesce(sum(cogs_minor), 0)::bigint AS cogs FROM freight.trip_margins`),
      audits: await sql.query(`SELECT a.trip_id, t.ref, a.result, a.rate_ok, a.proof_ok, a.invoice_ok, a.audited_at FROM ledger.audits a JOIN exec.trips t ON t.id = a.trip_id ORDER BY a.audited_at DESC LIMIT 50`),
      recon: await reconStatus(sql),
    }));
  });
  app.post('/api/v1/ops/payee-accounts/:id/review', { schema: { tags: ['Ops'], params: IdParams, body: T.Object({ approve: T.Boolean(), note: T.String({ minLength: 3, maxLength: 300 }) }) } }, async (req) => {
    const actor = auth(req);
    requirePerm(actor, 'ops:finance');
    await S.db.system((sql) => approvePayee(sql, actor, req.params.id, req.body.approve, req.body.note));
    return { ok: true };
  });
}
