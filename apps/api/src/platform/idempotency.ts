// Idempotency-Key support for mutating endpoints: the first response is stored and replayed for retries
// (mobile clients on flaky highways retry aggressively). Reusing a key with a different body is a 409.

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { sha256Hex } from '../lib/crypto.ts';
import { AppError } from '../lib/errors.ts';
import { S } from './services.ts';

type IdemReq = FastifyRequest & { idem?: { orgId: string; key: string } };

export function registerIdempotency(app: FastifyInstance) {
  app.addHook('preHandler', async (req: IdemReq, reply: FastifyReply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || !req.actor || !['POST', 'PUT', 'PATCH'].includes(req.method)) return;
    if (key.length > 120) throw new AppError(400, 'IDEMPOTENCY_KEY_INVALID', 'Idempotency-Key must be at most 120 characters');
    const hash = sha256Hex(`${req.method} ${req.url} ${JSON.stringify(req.body ?? null)}`);
    const orgId = req.actor.orgId;
    const prior = (await S.db.query<{ request_hash: string; response_status: number | null; response_body: unknown }>(
      `SELECT request_hash, response_status, response_body FROM core.idempotency_keys WHERE org_id = $1 AND key = $2 AND expires_at > now()`,
      [orgId, key],
    ))[0];
    if (prior) {
      if (prior.request_hash !== hash) throw new AppError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request');
      if (prior.response_status === null) throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'The original request is still being processed');
      reply.header('idempotent-replayed', 'true');
      return reply.status(prior.response_status).send(prior.response_body);
    }
    await S.db.query(
      `INSERT INTO core.idempotency_keys (org_id, key, method, path, request_hash) VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
      [orgId, key, req.method, req.url.slice(0, 300), hash],
    );
    req.idem = { orgId, key };
  });

  app.addHook('onSend', async (req: IdemReq, reply, payload) => {
    if (!req.idem) return payload;
    const { orgId, key } = req.idem;
    if (reply.statusCode >= 500) {
      // Server errors are not cached so the client can retry.
      await S.db.query(`DELETE FROM core.idempotency_keys WHERE org_id = $1 AND key = $2`, [orgId, key]);
      return payload;
    }
    let body: unknown = null;
    try {
      body = typeof payload === 'string' ? JSON.parse(payload) : null;
    } catch {
      body = null;
    }
    await S.db.query(`UPDATE core.idempotency_keys SET response_status = $3, response_body = $4 WHERE org_id = $1 AND key = $2`, [orgId, key, reply.statusCode, JSON.stringify(body)]);
    return payload;
  });
}
