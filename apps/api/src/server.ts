// Process entry point: build the app, seed demo data in development, listen, shut down gracefully.

import { buildApp } from './app.ts';
import { S } from './platform/services.ts';
import { runTask } from './platform/jobs.ts';

const app = await buildApp();

if (S.cfg.seedDemo) {
  const { seedDemo } = await import('./sim/seed.ts');
  const r = await seedDemo();
  if (r.seeded) app.log.info(r, 'demo data seeded');
  const { seedPaperwork } = await import('./sim/seed-paperwork.ts');
  await seedPaperwork().catch((e) => app.log.error({ err: e }, 'paperwork seed failed'));
  const { seedInsights } = await import('./sim/seed-insights.ts');
  await seedInsights().catch((e) => app.log.error({ err: e }, 'insights seed failed'));
  const { seedGroundOps } = await import('./sim/seed-groundops.ts');
  await seedGroundOps().catch((e) => app.log.error({ err: e }, 'ground-ops seed failed'));
  const { seedCare } = await import('./sim/seed-care.ts');
  await seedCare().catch((e) => app.log.error({ err: e }, 'care seed failed'));
  const { seedAdvantage } = await import('./sim/seed-advantage.ts');
  await seedAdvantage().catch((e) => app.log.error({ err: e }, 'advantage seed failed'));
}

await app.listen({ port: S.cfg.port, host: S.cfg.host });
app.log.info(`FleetMatch API on ${S.cfg.apiBaseUrl} · OpenAPI docs at ${S.cfg.apiBaseUrl}/docs · database ${S.db.kind}`);

// Warm analytics shortly after boot so dashboards have data.
if (S.cfg.workers) {
  setTimeout(() => {
    for (const t of ['intel.rates', 'intel.forecast', 'trust.recompute', 'recon.hourly']) void runTask(t).catch(() => undefined);
  }, 3000).unref();
}

let closing = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, async () => {
    if (closing) return;
    closing = true;
    app.log.info(`${sig} received, draining…`);
    const timer = setTimeout(() => process.exit(1), 15_000);
    timer.unref();
    await app.close();
    process.exit(0);
  });
}
