import type { App } from './lib/http.ts';
import { registerCoreRoutes } from './routes/core-routes.ts';
import { registerFreightRoutes } from './routes/freight-routes.ts';
import { registerTripRoutes } from './routes/trip-routes.ts';
import { registerDriverRoutes } from './routes/driver-routes.ts';
import { registerConsigneeRoutes } from './routes/consignee-routes.ts';
import { registerMarketRoutes } from './routes/market-routes.ts';
import { registerFinanceRoutes } from './routes/finance-routes.ts';
import { registerOpsRoutes } from './routes/ops-routes.ts';
import { registerFleet } from './modules/fleet.ts';
import { registerPaperworkRoutes } from './routes/paperwork-routes.ts';
import { registerInsightsRoutes } from './routes/insights-routes.ts';
import { registerGroundOpsRoutes } from './routes/groundops-routes.ts';
import { registerCareRoutes } from './routes/care-routes.ts';
import { registerAdvantageRoutes } from './routes/advantage-routes.ts';
// Side-effect imports register event handlers and job queues.
import './modules/risk.ts';
import './modules/settlement.ts';
import './modules/compliance.ts';
import './platform/webhooks.ts';
import './platform/notify.ts';

export async function routes(app: App) {
  registerCoreRoutes(app);
  registerFleet(app);
  registerFreightRoutes(app);
  registerTripRoutes(app);
  registerDriverRoutes(app);
  registerConsigneeRoutes(app);
  registerMarketRoutes(app);
  registerFinanceRoutes(app);
  registerOpsRoutes(app);
  registerPaperworkRoutes(app);
  registerInsightsRoutes(app);
  registerGroundOpsRoutes(app);
  registerCareRoutes(app);
  registerAdvantageRoutes(app);
}
