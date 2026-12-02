// Partner API platform: signed webhooks with retries and delivery logs.
// Signature header: FleetMatch-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>

import { hmacHex, randomToken } from '../lib/crypto.ts';
import { badRequest } from '../lib/errors.ts';
import type { Sql } from '../db/client.ts';
import { on } from './events.ts';
import { registerJob, enqueue } from './jobs.ts';
import { S } from './services.ts';

export function signPayload(secret: string, body: string, ts = Math.floor(Date.now() / 1000)): string {
  return `t=${ts},v1=${hmacHex(secret, `${ts}.${body}`)}`;
}

export function verifySignature(secret: string, body: string, header: string, toleranceSec = 300): boolean {
  const parts = Object.fromEntries(header.split(',').map((p) => p.split('=') as [string, string]));
  const ts = Number(parts.t);
  if (!ts || Math.abs(Date.now() / 1000 - ts) > toleranceSec) return false;
  return hmacHex(secret, `${ts}.${body}`) === parts.v1;
}

function validateUrl(url: string) {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw badRequest('INVALID_URL', 'Webhook URL is not valid');
  }
  if (S.cfg.isProd && u.protocol !== 'https:') throw badRequest('INSECURE_URL', 'Webhook URLs must use HTTPS');
  // SSRF guard: no loopback/link-local/private targets in production.
  if (S.cfg.isProd && /^(localhost|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|\[?::1\]?)/.test(u.hostname)) {
    throw badRequest('PRIVATE_URL', 'Webhook URLs must be publicly routable');
  }
}

export async function createEndpoint(sql: Sql, orgId: string, url: string, events: string[]) {
  validateUrl(url);
  const secret = `whsec_${randomToken(24)}`;
  const row = await sql.one<{ id: string }>(`INSERT INTO core.webhook_endpoints (org_id, url, secret, events) VALUES ($1, $2, $3, $4) RETURNING id`, [orgId, url, secret, events]);
  return { id: row.id, secret };
}

// Fan-out: one delivery per subscribed endpoint of every organisation the event concerns.
on('*', 'webhooks.fanout', async (evt) => {
  if (!evt.orgIds.length) return;
  await S.db.system(async (sql) => {
    const eps = await sql.query<{ id: string; org_id: string }>(
      `SELECT id, org_id FROM core.webhook_endpoints WHERE active AND org_id = ANY($1) AND (cardinality(events) = 0 OR $2 = ANY(events) OR '*' = ANY(events))`,
      [evt.orgIds, evt.type],
    );
    for (const ep of eps) {
      const exists = await sql.maybe(`SELECT 1 FROM core.webhook_deliveries WHERE endpoint_id = $1 AND event_id = $2`, [ep.id, evt.id]);
      if (exists) continue;
      const d = await sql.one<{ id: string }>(
        `INSERT INTO core.webhook_deliveries (endpoint_id, org_id, event_id, event_type, payload) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [ep.id, ep.org_id, evt.id, evt.type, JSON.stringify({ id: evt.id, type: evt.type, created_at: evt.createdAt, data: evt.payload })],
      );
      await enqueue(sql, 'webhook.deliver', { deliveryId: d.id });
    }
  });
});

registerJob('webhook.deliver', async (p) => {
  const id = String(p.deliveryId);
  const d = await S.db.system((sql) =>
    sql.maybe<{ id: string; url: string; secret: string; payload: unknown; attempts: number; endpoint_id: string; status: string }>(
      `SELECT d.id, d.payload, d.attempts, d.endpoint_id, d.status, e.url, e.secret FROM core.webhook_deliveries d JOIN core.webhook_endpoints e ON e.id = d.endpoint_id WHERE d.id = $1`,
      [id],
    ),
  );
  if (!d || d.status !== 'PENDING') return;
  const body = JSON.stringify(d.payload);
  const started = Date.now();
  let status = 0;
  let error: string | null = null;
  try {
    const res = await fetch(d.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'FleetMatch-Webhooks/1.0', 'fleetmatch-signature': signPayload(d.secret, body) },
      body,
      signal: AbortSignal.timeout(8000),
    });
    status = res.status;
    if (!res.ok) error = `HTTP ${res.status}`;
  } catch (e) {
    error = (e as Error).message;
  }
  const ms = Date.now() - started;
  await S.db.system(async (sql) => {
    if (!error) {
      await sql.query(`UPDATE core.webhook_deliveries SET status = 'DELIVERED', attempts = attempts + 1, response_status = $2, response_ms = $3, delivered_at = now(), last_error = NULL WHERE id = $1`, [id, status, ms]);
      await sql.query(`UPDATE core.webhook_endpoints SET failure_count = 0 WHERE id = $1`, [d.endpoint_id]);
      return;
    }
    const attempts = d.attempts + 1;
    const dead = attempts >= 8;
    await sql.query(
      `UPDATE core.webhook_deliveries SET status = $2, attempts = $3, response_status = $4, response_ms = $5, last_error = $6, next_attempt_at = now() + make_interval(secs => $7) WHERE id = $1`,
      [id, dead ? 'DEAD' : 'PENDING', attempts, status || null, ms, error, Math.min(6 * 3600, 30 * 2 ** attempts)],
    );
    await sql.query(`UPDATE core.webhook_endpoints SET failure_count = failure_count + 1, active = CASE WHEN failure_count + 1 >= 50 THEN false ELSE active END WHERE id = $1`, [d.endpoint_id]);
    if (!dead) await enqueue(sql, 'webhook.deliver', { deliveryId: id }, { runAt: new Date(Date.now() + Math.min(6 * 3600, 30 * 2 ** attempts) * 1000) });
  });
});
