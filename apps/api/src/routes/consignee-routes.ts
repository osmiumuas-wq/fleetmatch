// Zero-login, zero-JavaScript server-rendered pages (S14/S15, F09) — small enough for 2G at a dock.
//   /c/t/:token   read-only tracking (no prices, no personal data)
//   /c/p/:token   proof of delivery: 6-digit dock PIN (5-attempt hard lock) -> full accept or shortage/damage
//   /c/f/:token   driver family connect (consent-gated, coarse location only)

import type { FastifyReply } from 'fastify';
import type { App } from '../lib/http.ts';
import { TRIP_STATE_LABEL, type TripState } from '@fleetmatch/shared';
import { S } from '../platform/services.ts';
import { confirmPod, lookupToken, podSessionValid, unlockPod, verifyOfflineCode } from '../modules/pod.ts';
import { tokenDigest } from '../modules/exec.ts';
import { renderTripDocument } from '../modules/documents.ts';
import { buildActor } from '../platform/actor.ts';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const CSS = `*{box-sizing:border-box}body{margin:0;font:15px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f1f5f9;color:#0f172a}
header{background:#0f172a;color:#fff;padding:14px 18px;font-weight:700}header b{color:#38bdf8}main{max-width:520px;margin:0 auto;padding:16px}
.card{background:#fff;border-radius:14px;padding:16px;margin-bottom:12px;box-shadow:0 1px 2px #0002}h1{font-size:19px;margin:0 0 6px}.muted{color:#64748b;font-size:13px}
.pill{display:inline-block;padding:3px 10px;border-radius:99px;background:#e0f2fe;color:#075985;font-weight:600;font-size:13px}.ok{background:#dcfce7;color:#166534}.warn{background:#fef3c7;color:#92400e}.bad{background:#fee2e2;color:#991b1b}
.bar{height:8px;background:#e2e8f0;border-radius:9px;overflow:hidden;margin:10px 0}.bar i{display:block;height:100%;background:#0ea5e9}
ol{padding-left:18px;margin:6px 0}li{margin:4px 0}input,select,textarea{width:100%;font:inherit;padding:12px;border:1px solid #cbd5e1;border-radius:10px;margin:6px 0 12px}
button{width:100%;padding:14px;border:0;border-radius:12px;font:inherit;font-weight:700;color:#fff;background:#0f172a;margin:4px 0;cursor:pointer}button.green{background:#16a34a}button.amber{background:#d97706}
.pin{letter-spacing:10px;text-align:center;font-size:26px;font-weight:700}dl{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;margin:8px 0}dt{color:#64748b}dd{margin:0;font-weight:600}
details{margin-top:8px}summary{cursor:pointer;font-weight:600;padding:6px 0}a{color:#0369a1}`;

function page(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)} · FleetMatch</title><style>${CSS}</style></head><body><header>FleetMatch <b>Ω</b></header><main>${body}</main></body></html>`;
}

function send(reply: FastifyReply, status: number, html: string) {
  return reply.status(status).header('content-type', 'text/html; charset=utf-8').header('cache-control', 'no-store').header('referrer-policy', 'no-referrer').header('x-robots-tag', 'noindex').send(html);
}

const notFoundPage = () => page('Link expired', `<div class="card"><h1>This link is not valid</h1><p class="muted">It may have expired or been replaced. Ask the sender for a new link.</p></div>`);

async function tripSummary(tripId: string) {
  return S.db.system(async (sql) => {
    const t = await sql.one<{ ref: string; state: TripState; load: { origin: { name: string }; destination: { name: string }; registrationNo?: string; packages?: number; commodity?: string; cargoType?: string; weightKg: number }; eta_at: Date | null; progress_pct: number; last_ping_at: Date | null; delivered_at: Date | null; departed_at: Date | null; pod_grade: string | null; shipment_id: string; open_exceptions: number }>(
      `SELECT ref, state, load, eta_at, progress_pct, last_ping_at, delivered_at, departed_at, pod_grade, shipment_id, open_exceptions FROM exec.trips WHERE id = $1`,
      [tripId],
    );
    const events = await sql.query<{ at: Date; title: string; kind: string }>(`SELECT at, title, kind FROM exec.trip_events WHERE trip_id = $1 AND kind IN ('STATE_CHANGE') ORDER BY seq`, [tripId]);
    const seal = await sql.maybe<{ payload_canonical: string }>(`SELECT payload_canonical FROM exec.evidence WHERE trip_id = $1 AND event_type IN ('SEAL_RECORDED','LOADING_COMPLETE') AND ack_state = 'ACCEPTED' ORDER BY received_at DESC LIMIT 1`, [tripId]);
    const quarantine = await sql.maybe(`SELECT 1 FROM exec.evidence e WHERE e.trip_id = $1 AND e.ack_state = 'QUARANTINED_E1' AND NOT EXISTS (SELECT 1 FROM exec.evidence_resolutions r WHERE r.evidence_id = e.id)`, [tripId]);
    let sealNo: string | null = null;
    try {
      sealNo = seal ? (JSON.parse(seal.payload_canonical).seal ?? null) : null;
    } catch {
      sealNo = null;
    }
    return { t, events, sealNo, underVerification: !!quarantine };
  });
}

const fmtTime = (d: Date | string | null) => (d ? new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');

export function registerConsigneeRoutes(app: App) {
  // ---------------------------------------------------------------- read-only tracking
  app.get<{ Params: { token: string } }>('/c/t/:token', { schema: { hide: true } }, async (req, reply) => {
    const row = await S.db.system((sql) => lookupToken(sql, req.params.token, 'TRACK'));
    if (!row) return send(reply, 404, notFoundPage());
    const { t, events, underVerification } = await tripSummary(row.trip_id);
    const delivered = ['DELIVERED_CLEAN', 'DELIVERED_EXCEPTION', 'AUDITED_3WAY', 'DISPUTED_HOLD', 'SETTLED'].includes(t.state);
    const stale = t.last_ping_at && Date.now() - new Date(t.last_ping_at).getTime() > 3 * 3_600_000;
    const body = `<div class="card"><span class="pill ${delivered ? 'ok' : ''}">${esc(TRIP_STATE_LABEL[t.state] ?? t.state)}</span>
      <h1 style="margin-top:10px">${esc(t.load.origin.name)} → ${esc(t.load.destination.name)}</h1>
      <p class="muted">Shipment ${esc(t.ref)} · Truck ${esc(t.load.registrationNo ?? '')}</p>
      <div class="bar"><i style="width:${Math.min(100, Number(t.progress_pct))}%"></i></div>
      <dl><dt>${delivered ? 'Delivered' : 'Expected'}</dt><dd>${esc(fmtTime(delivered ? t.delivered_at : t.eta_at))}</dd><dt>Last update</dt><dd>${esc(fmtTime(t.last_ping_at))}${stale ? ' <span class="pill warn">signal weak</span>' : ''}</dd></dl>
      ${underVerification ? '<p><span class="pill warn">Documentation under verification</span></p>' : ''}</div>
      <div class="card"><b>Timeline</b><ol>${events.map((e) => `<li>${esc(e.title)} <span class="muted">· ${esc(fmtTime(e.at))}</span></li>`).join('')}</ol></div>
      <p class="muted">This page shows delivery progress only. It refreshes when you reload.</p>`;
    return send(reply, 200, page(`Tracking ${t.ref}`, body));
  });

  // ---------------------------------------------------------------- proof of delivery
  const podCookie = (token: string) => `fm_pod_${tokenDigest(token).slice(0, 16)}`;

  app.get<{ Params: { token: string } }>('/c/p/:token', { schema: { hide: true } }, async (req, reply) => {
    const row = await S.db.system((sql) => lookupToken(sql, req.params.token, 'POD'));
    if (!row) return send(reply, 404, notFoundPage());
    const { t, sealNo, underVerification } = await tripSummary(row.trip_id);
    if (row.consumed_at) {
      return send(reply, 200, page('Delivery confirmed', `<div class="card"><span class="pill ok">Confirmed</span><h1 style="margin-top:10px">Thank you</h1><p>Delivery of ${esc(t.ref)} was recorded (${esc(t.pod_grade ?? 'E5')}).</p><p><a href="/c/p/${esc(req.params.token)}/receipt.pdf">Download receipt (PDF)</a></p></div>`));
    }
    if (row.locked_at || row.pin_attempts >= 5) {
      return send(reply, 403, page('Locked', `<div class="card"><span class="pill bad">DOCK_PIN_LOCKED</span><h1 style="margin-top:10px">Too many wrong PINs</h1><p>For security this link is locked. Ask the shipper to issue a new delivery link.</p></div>`));
    }
    const session = await S.db.system((sql) => podSessionValid(sql, req.params.token, req.cookies?.[podCookie(req.params.token)]));
    if (!session) {
      return send(reply, 200, page('Confirm delivery', `<div class="card"><h1>Confirm delivery</h1><p class="muted">${esc(t.load.origin.name)} → ${esc(t.load.destination.name)} · Truck ${esc(t.load.registrationNo ?? '')}</p>
        <form method="post" action="/c/p/${esc(req.params.token)}/unlock"><label>Enter the 6-digit dock PIN sent to you</label><input class="pin" name="pin" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" required autofocus>
        <button>Unlock</button></form>${row.pin_attempts ? `<p class="muted">${5 - row.pin_attempts} attempt(s) left.</p>` : ''}</div>`));
    }
    const body = `<div class="card"><span class="pill">${esc(TRIP_STATE_LABEL[t.state] ?? t.state)}</span><h1 style="margin-top:10px">Shipment ${esc(t.ref)}</h1>
      <dl><dt>Truck</dt><dd>${esc(t.load.registrationNo ?? '')}</dd><dt>Goods</dt><dd>${esc(t.load.commodity ?? t.load.cargoType ?? '')}</dd><dt>Packages</dt><dd>${esc(t.load.packages ?? '—')}</dd><dt>Weight</dt><dd>${esc(t.load.weightKg)} kg</dd><dt>Seal no.</dt><dd>${esc(sealNo ?? '—')}</dd></dl>
      ${underVerification ? '<p><span class="pill warn">A pickup photo is being re-verified; you can still confirm what you received.</span></p>' : ''}</div>
      <div class="card"><form method="post" action="/c/p/${esc(req.params.token)}/confirm"><input type="hidden" name="outcome" value="FULL"><label>Received by</label><input name="receiverName" maxlength="80" placeholder="Your name"><button class="green">✓ All received in good condition</button></form>
      <details><summary>Report shortage or damage</summary><form method="post" action="/c/p/${esc(req.params.token)}/confirm"><select name="outcome"><option value="SHORTAGE">Shortage</option><option value="DAMAGE">Damage</option></select>
      <label>Packages received</label><input name="deliveredPackages" inputmode="numeric" pattern="[0-9]*"><label>Short / damaged packages</label><input name="affected" inputmode="numeric" pattern="[0-9]*" required>
      <label>Remarks</label><textarea name="remarks" rows="2" maxlength="300"></textarea><input type="hidden" name="receiverName" value=""><button class="amber">Submit with exception</button></form></details>
      <details><summary>No signal at the dock? Enter the driver's offline code</summary><form method="post" action="/c/p/${esc(req.params.token)}/offline"><label>Code shown on the driver's phone</label><input name="nonce" placeholder="Reference (e.g. 4f2a…)" maxlength="16" required><input class="pin" name="code" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" required><button>Verify code &amp; confirm</button></form></details></div>`;
    return send(reply, 200, page(`Confirm ${t.ref}`, body));
  });

  app.post<{ Params: { token: string }; Body: { pin?: string } }>('/c/p/:token/unlock', { schema: { hide: true }, config: { rateLimit: { max: 10, timeWindow: '1 minute' } } }, async (req, reply) => {
    const r = await S.db.system((sql) => unlockPod(sql, req.params.token, String(req.body?.pin ?? '').trim()));
    if (r.ok) {
      reply.setCookie(podCookie(req.params.token), r.session, { httpOnly: true, sameSite: 'strict', secure: S.cfg.isProd, path: `/c/p/${req.params.token}`, maxAge: 1800 });
      return reply.redirect(`/c/p/${req.params.token}`, 303);
    }
    if (r.code === 'DOCK_PIN_LOCKED') return send(reply, 403, page('Locked', `<div class="card"><span class="pill bad">DOCK_PIN_LOCKED</span><h1 style="margin-top:10px">Link locked</h1><p>Five wrong PINs were entered. Ask the shipper for a new link.</p></div>`));
    if (r.code === 'PIN_INVALID') return send(reply, 403, page('Wrong PIN', `<div class="card"><span class="pill bad">Wrong PIN</span><p>${r.attemptsLeft} attempt(s) left.</p><p><a href="/c/p/${esc(req.params.token)}">Try again</a></p></div>`));
    return send(reply, 404, notFoundPage());
  });

  app.post<{ Params: { token: string }; Body: Record<string, string> }>('/c/p/:token/confirm', { schema: { hide: true } }, async (req, reply) => {
    const session = req.cookies?.[podCookie(req.params.token)];
    const b = req.body ?? {};
    const outcome = (['FULL', 'SHORTAGE', 'DAMAGE'].includes(b.outcome ?? '') ? b.outcome : 'FULL') as 'FULL' | 'SHORTAGE' | 'DAMAGE';
    const affected = Number.parseInt(b.affected ?? '', 10);
    const result = await S.db.system(async (sql) => {
      const row = await podSessionValid(sql, req.params.token, session);
      if (!row) return null;
      return confirmPod(sql, row, {
        outcome,
        deliveredPackages: Number.parseInt(b.deliveredPackages ?? '', 10) || null,
        shortPackages: outcome === 'SHORTAGE' && affected ? affected : null,
        damagedPackages: outcome === 'DAMAGE' && affected ? affected : null,
        remarks: (b.remarks ?? '').slice(0, 300) || null,
        receiverName: (b.receiverName ?? '').slice(0, 80) || null,
      });
    });
    if (!result) return send(reply, 403, page('Session expired', `<div class="card"><h1>Please unlock again</h1><p><a href="/c/p/${esc(req.params.token)}">Enter the dock PIN</a></p></div>`));
    return send(reply, 200, page('Delivery recorded', `<div class="card"><span class="pill ${outcome === 'FULL' ? 'ok' : 'warn'}">${outcome === 'FULL' ? 'Delivered' : 'Delivered with exception'}</span><h1 style="margin-top:10px">Thank you</h1><p>Your confirmation for ${esc(result.tripRef)} is recorded and signed into the evidence chain (E5).</p><p><a href="/c/p/${esc(req.params.token)}/receipt.pdf">Download receipt (PDF)</a></p></div>`));
  });

  app.post<{ Params: { token: string }; Body: Record<string, string> }>('/c/p/:token/offline', { schema: { hide: true } }, async (req, reply) => {
    const session = req.cookies?.[podCookie(req.params.token)];
    const result = await S.db.system(async (sql) => {
      const row = await podSessionValid(sql, req.params.token, session);
      if (!row) return 'NO_SESSION' as const;
      const ok = /^[0-9a-f]{4,16}$/i.test(req.body?.nonce ?? '') && (await verifyOfflineCode(sql, row.trip_id, String(req.body.nonce).toLowerCase(), String(req.body?.code ?? '')));
      if (!ok) return 'BAD_CODE' as const;
      return confirmPod(sql, row, { outcome: 'FULL', remarks: 'Confirmed with the driver-hosted offline code', receiverName: null });
    });
    if (result === 'NO_SESSION') return send(reply, 403, page('Session expired', `<div class="card"><p><a href="/c/p/${esc(req.params.token)}">Enter the dock PIN again</a></p></div>`));
    if (result === 'BAD_CODE') return send(reply, 403, page('Code not valid', `<div class="card"><span class="pill bad">Code not valid</span><p>Check the reference and the 6-digit code on the driver's screen.</p><p><a href="/c/p/${esc(req.params.token)}">Back</a></p></div>`));
    return send(reply, 200, page('Delivery recorded', `<div class="card"><span class="pill ok">Delivered</span><h1 style="margin-top:10px">Confirmed with the offline code</h1><p>${esc(result.tripRef)} is recorded (E5).</p></div>`));
  });

  app.get<{ Params: { token: string } }>('/c/p/:token/receipt.pdf', { schema: { hide: true } }, async (req, reply) => {
    const row = await S.db.system(async (sql) => {
      const r = await sql.maybe<{ trip_id: string; consumed_at: Date | null; expires_at: Date }>(`SELECT trip_id, consumed_at, expires_at FROM exec.share_tokens WHERE token_hash = $1 AND kind = 'POD'`, [tokenDigest(req.params.token)]);
      return r && r.consumed_at && new Date(r.expires_at).getTime() > Date.now() - 30 * 86400_000 ? r : null;
    });
    if (!row) return send(reply, 404, notFoundPage());
    const consignee = buildActor({ kind: 'system', userId: null, name: 'Consignee', orgId: '00000000-0000-0000-0000-000000000000', orgType: 'SHIPPER', orgName: 'Consignee', role: 'VIEWER', membershipId: null, driverId: null, sessionId: null, apiKeyId: null, scopes: null, locale: 'en', ip: null });
    const pdf = await renderTripDocument(consignee, row.trip_id, 'pod', null);
    return reply.header('content-type', 'application/pdf').send(pdf);
  });

  // ---------------------------------------------------------------- driver family connect
  app.get<{ Params: { token: string } }>('/c/f/:token', { schema: { hide: true } }, async (req, reply) => {
    const data = await S.db.system(async (sql) => {
      const link = await sql.maybe<{ driver_id: string; name: string; share_live_trip: boolean; active: boolean }>(`SELECT driver_id, name, share_live_trip, active FROM care.family_links WHERE token_hash = $1`, [tokenDigest(req.params.token)]);
      if (!link || !link.active) return null;
      const d = await sql.one<{ name: string }>(`SELECT name FROM fleet.drivers WHERE id = $1`, [link.driver_id]);
      const trip = link.share_live_trip
        ? await sql.maybe<{ state: TripState; load: { origin: { name: string }; destination: { name: string } }; eta_at: Date | null; last_ping_at: Date | null; progress_pct: number }>(`SELECT state, load, eta_at, last_ping_at, progress_pct FROM exec.trips WHERE driver_id = $1 AND state IN ('DISPATCH_CLEARED','EN_ROUTE_PICKUP','AT_PICKUP_LOADING','IN_TRANSIT','UNLOADING_DOCK') ORDER BY created_at DESC LIMIT 1`, [link.driver_id])
        : null;
      const sos = await sql.maybe<{ kind: string; created_at: Date; status: string }>(`SELECT kind, created_at, status FROM care.sos WHERE driver_id = $1 AND created_at > now() - interval '24 hours' ORDER BY created_at DESC LIMIT 1`, [link.driver_id]);
      return { link, driver: d, trip, sos };
    });
    if (!data) return send(reply, 404, notFoundPage());
    const { driver, trip, sos } = data;
    const body = `<div class="card"><h1>${esc(driver.name)}</h1>${sos && sos.status !== 'RESOLVED' ? `<p><span class="pill bad">SOS · ${esc(sos.kind)} · ${esc(fmtTime(sos.created_at))}</span> The fleet and FleetMatch support have been alerted.</p>` : '<p><span class="pill ok">All well</span></p>'}
      ${trip ? `<p><b>${esc(trip.load.origin.name)} → ${esc(trip.load.destination.name)}</b></p><div class="bar"><i style="width:${Math.min(100, Number(trip.progress_pct))}%"></i></div><dl><dt>Status</dt><dd>${esc(TRIP_STATE_LABEL[trip.state])}</dd><dt>Expected arrival</dt><dd>${esc(fmtTime(trip.eta_at))}</dd><dt>Last update</dt><dd>${esc(fmtTime(trip.last_ping_at))}</dd></dl>` : '<p class="muted">Not on a trip right now, or trip sharing is turned off.</p>'}
      </div><p class="muted">Shared by ${esc(driver.name)} with consent. They can stop sharing at any time.</p>`;
    return send(reply, 200, page(`${driver.name}`, body));
  });
}
