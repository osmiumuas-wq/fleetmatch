// Universal Notification Centre: in-app inbox plus SMS / WhatsApp / e-mail / push through the Messaging port.
// External recipients are referenced by PII-vault id and decrypted only at delivery time, so clear-text
// phone numbers never land in the jobs table or logs.

import type { Sql } from '../db/client.ts';
import { enqueue, registerJob } from './jobs.ts';
import { S } from './services.ts';
import { vaultGet } from './vault.ts';

export type Severity = 'INFO' | 'SUCCESS' | 'WARNING' | 'CRITICAL';
export type Channel = 'IN_APP' | 'SMS' | 'WHATSAPP' | 'EMAIL' | 'PUSH';

export interface NotifyInput {
  orgId: string;
  userId?: string | null; // null = every member of the organisation
  template: string;
  title: string;
  body: string;
  link?: string;
  severity?: Severity;
  data?: Record<string, unknown>;
  channels?: Channel[];
  recipientVaultId?: string | null; // PII vault reference for SMS/WhatsApp
  recipientMasked?: string | null;
  recipientEmail?: string | null; // business e-mail addresses are not vaulted
}

export async function notify(sql: Sql, n: NotifyInput): Promise<void> {
  const channels = n.channels ?? ['IN_APP'];
  for (const ch of channels) {
    const external = ch !== 'IN_APP';
    if (external && !n.recipientVaultId && !n.recipientEmail) continue;
    const row = await sql.one<{ id: string }>(
      `INSERT INTO core.notifications (org_id, user_id, channel, template, title, body, link, data, severity, recipient, status, sent_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CASE WHEN $11 = 'SENT' THEN now() END) RETURNING id`,
      [n.orgId, n.userId ?? null, ch, n.template, n.title, n.body, n.link ?? null, JSON.stringify(n.data ?? {}), n.severity ?? 'INFO', n.recipientMasked ?? n.recipientEmail ?? null, external ? 'PENDING' : 'SENT'],
    );
    if (external) {
      await enqueue(sql, 'notify.deliver', { id: row.id, channel: ch, vaultId: n.recipientVaultId ?? null, email: n.recipientEmail ?? null, text: `${n.title}: ${n.body}${n.link ? ` ${n.link}` : ''}` });
    }
  }
}

registerJob('notify.deliver', async (p) => {
  const { id, channel, vaultId, email, text } = p as { id: string; channel: Channel; vaultId: string | null; email: string | null; text: string };
  if (channel === 'IN_APP') return;
  try {
    const to = vaultId ? await S.db.system((sql) => vaultGet(sql, vaultId)) : email;
    if (!to) throw new Error('No recipient');
    await S.adapters.messaging.send(channel, to, text);
    await S.db.system((sql) => sql.query(`UPDATE core.notifications SET status = 'SENT', sent_at = now() WHERE id = $1`, [id]));
  } catch (e) {
    await S.db.system((sql) => sql.query(`UPDATE core.notifications SET status = 'FAILED' WHERE id = $1`, [id]));
    // Erased recipients are permanent failures; everything else retries.
    if ((e as { code?: string }).code === 'DEK_SHREDDED') return;
    throw e;
  }
});

// Notify org members holding one of the given roles (or the whole org inbox when roles is empty).
export async function notifyOrg(sql: Sql, orgId: string, n: Omit<NotifyInput, 'orgId' | 'userId'>, roles: string[] = []) {
  if (!roles.length) return notify(sql, { ...n, orgId, userId: null });
  const members = await sql.query<{ user_id: string }>(`SELECT user_id FROM core.memberships WHERE org_id = $1 AND status = 'ACTIVE' AND role = ANY($2)`, [orgId, roles]);
  for (const m of members) await notify(sql, { ...n, orgId, userId: m.user_id });
}
