# FleetMatch Ω

FleetMatch Ω is a logistics platform for Indian road freight. It covers the freight marketplace, carrier dispatch, a live control tower, escrow settlement on a double-entry ledger, the driver app, and the service networks drivers and fleets need on the road: food, parking, rest, roadside help, fuel, workshops, weighbridges, insurance and more.

It also handles the paperwork around every load:
- **Paperwork engine:** works out which of 48 documents a load needs (trip, GST, vehicle, driver, dangerous goods, over-dimensional cargo, EXIM), shows their live status and generates the ones FleetMatch can produce.
- **FASTag & tolls:** tag wallets, plaza debits per trip, anomaly detection and chargebacks, and a toll planner.
- **EXIM & ports:** export/import jobs with the customs broker on the same page, ISO 6346-checked containers, SOLAS VGM, ICEGATE and LDB status, cut-offs, and detention & demurrage clocks.
- **Compliance:** e-challans matched to the trip and driver, a renewals planner, and a regulatory-update register.

It implements the specifications in [`docs/architecture`](docs/architecture), [`specs/001-phase1-foundation`](specs/001-phase1-foundation) and the constitution [`.specify/memory/constitution.md`](.specify/memory/constitution.md) (principles P1–P12, decisions DEC-001…015). [`docs/IMPLEMENTATION.md`](docs/IMPLEMENTATION.md) maps every principle and business division to the code that enforces it.

## Quick start

Requirements: **Node.js 24+**. Nothing else is needed. By default the database is PostgreSQL compiled to WebAssembly (PGlite), stored in `apps/api/.data`.

```bash
npm install
npm run dev
```

- Web app: http://localhost:5173
- API: http://localhost:4000 · OpenAPI docs: http://localhost:4000/docs

The first start runs the migrations and seeds a demo network: 23 organisations, a fleet of trucks and drivers, about 150 historical trips, live trips in every state, service partners, disputes, risk signals and support tickets. A simulator moves the trucks and creates new freight.

### Demo accounts

Every account uses the password `fleetmatch123`. You can also click an account on the sign-in page.

| Portal | Account | What to try |
|---|---|---|
| Shipper | `priya@sundaramtextiles.in`, `meera@bharatsteel.in`, `arjun@kaveriagro.in` | Book a truck with an instant quote, track live trips, paperwork checklist per load, EXIM jobs (export, import, VGM, D&D), dock calendar with bookable slots, dock wait and detention claims, procurement RFQs (lane bidding that awards into rate contracts), cold-chain temperature record and certificate, invoices, disputes and claims, analytics and carbon |
| Carrier | `senthil@namakkalroadways.in` (owner), `kavitha@namakkalroadways.in` (dispatcher), `rahul@westernexpress.in`, `arun@aruntransport.in` | Load board with net-payout cards, quote lock, dispatch workbench, Red Legal Hold, fleet and document health, backhaul, FASTag & tolls, compliance & e-challans, truck economics (P&L per truck, profit badge on every load, diesel checks), driver safety and road stops, tyre register (cost per 1,000 km by brand), honest ETA with legal breaks and city no-entry windows, dock slot booking, detention claims, fleet health (service due by km or days, do-not-dispatch trucks, job cards from drivers' checks), driver scorecards, contract bids on shipper RFQs, QuickPay (get a payout today for a small fixed fee; try `amit@gangalogistics.in`) |
| Service partner | `partner@dhabacollective.in`, `partner@safehalt.in`, `partner@truload.in`, `partner@portlink.in` (customs broker) | Order queue, completion with the customer's code, listings and capacity; PortLink works its clients' EXIM jobs |
| Platform ops | `ops@fleetmatch.in`, `finance@fleetmatch.in`, `risk@fleetmatch.in` | Control tower, compliance desk, risk centre, reconciliation, digital twin, city truck no-entry register, continuity drills, audit chain |
| Driver app | open http://localhost:5173/driver · phone `+91 90000 00001` | The OTP appears on screen in development. Consent screen, signed milestones, break timer and rest alerts, realistic arrival time, city no-entry warning and dock slot, "Stopped by officials" (with the GST MOV guide), Food tab (meals at each legal break, veg/home-cuisine filter, order ahead, meal allowance, hygiene reviews), daily truck check, my driving score, voice assistant (tap the mic and say "khana", "kitna door", "aaram"), reefer temperature card, SOS, help nearby, money, family connect, English/Hindi/Tamil |

Consignee proof-of-delivery links (`/c/p/<token>`) and the dock PIN are sent to the shipper when a truck arrives at the dock. You can find them in the shipper's notifications.

## Repository layout

```
apps/api        Fastify 5 API (TypeScript run natively by Node 24), migrations, domain modules, seed + simulator, tests
apps/web        React 19 + Vite web app: shipper, carrier, partner and ops portals; driver PWA at /driver
packages/shared Domain types, FSMs, money/GST maths, geo, vehicle classes, JCS + evidence-chain hashing (runs in browser and Node)
docs, specs     Product and architecture specifications
scripts         dev runner, licence gate, PostgreSQL smoke test
```

## Commands

| Command | Does |
|---|---|
| `npm run dev` | API (watch mode) + web dev server |
| `npm test` | API integration tests against in-memory PostgreSQL (lifecycle, security/RLS, tax) |
| `npm run typecheck` | Strict TypeScript across shared, api and web |
| `npm run build` | Production build of the web app |
| `npm start` | API only (serves the built web app when `WEB_DIST_DIR` is set) |
| `npm run db:reset` | Deletes the local PGlite database and stored files (development only) |
| `npm run licenses` | Dependency licence gate (DEC-015) |
| `DATABASE_URL=postgres://… node scripts/smoke-postgres.mjs` | Boots against a real PostgreSQL, seeds, and checks the main paths and tenant isolation |

## Running with PostgreSQL / Docker

```bash
cp .env.example .env    # set PII_MASTER_KEY (64 hex chars) and TOKEN_PEPPER
docker compose up --build
```

This starts PostgreSQL 17 and one image that serves the API and the web app at http://localhost:4000. It runs in production mode, so OTPs are not shown on screen. With the console messaging adapter they appear in `docker compose logs app`.

The database role in `DATABASE_URL` must own the schema. Migrations create the `fm_app` role, and every request transaction switches to it with `SET LOCAL ROLE`, so row-level security is enforced even for the owner connection. On managed hosts the owner is not a superuser; migrations 007 and 009 give it explicit owner policies and the right to switch roles, and the API refuses to start if the role switch does not work.

## Deploy to Render

[`render.yaml`](render.yaml) is a Render Blueprint: one Docker web service (API and web app on one port) and a managed PostgreSQL 17 database in Singapore, with generated secrets and the public demo turned on.

1. Open https://render.com/deploy?repo=https://github.com/osmiumuas-wq/fleetmatch and sign in to Render.
2. Review the blueprint and click **Apply**. The first build takes a few minutes. The first start runs the migrations and seeds the demo network.
3. Open the service URL. Demo logins work as above. In the driver app, the OTP is shown on screen for the seeded demo phones only (`PUBLIC_DEMO=true`).

On the free plan the service sleeps after 15 minutes idle, the database expires after 30 days, and uploaded files are lost on redeploy. Anyone can sign in with the published demo passwords, so never put real data on the demo.

## Configuration

See [`.env.example`](.env.example). Production refuses to start with the development `PII_MASTER_KEY` or `TOKEN_PEPPER`, or with `EXPOSE_DEV_SECRETS=true`.

## External providers

Every third-party system sits behind a port in `apps/api/src/adapters/ports.ts`. This build ships deterministic mock adapters, so the platform runs end to end with no accounts or keys:

| Port | Mock in this build | Production target |
|---|---|---|
| Payment rail (escrow, payouts, penny drop) | `mock-pa` | Razorpay Route (PA escrow) → Juspay Hyperswitch |
| Registries (VAHAN, SARATHI, ULIP) and GSP / NIC e-way bill | `mock-ulip-gsp` | ULIP + a GSP licensed for e-way bill and e-invoice |
| Maps and routing | great-circle × road factor | Mappls / PostGIS → Valhalla |
| Messaging (SMS, WhatsApp, e-mail) | console log | DLT-registered SMS + WhatsApp Business |
| File storage | local disk | S3-compatible object storage |
| FASTag issuer (tag status, top-up, chargeback) | `mock-netc-issuer` | Issuer bank FASTag APIs (NETC) |
| Customs EDI (shipping bill / bill of entry status) | `mock-icegate` | ICEGATE via a customs broker or ULIP |
| Container tracking | `mock-ldb` | Logistics Data Bank / port community system |
| Traffic fines | `mock-parivahan-echallan` | Parivahan e-challan |

Fault injection under **Ops → Business continuity** simulates outages of these providers, so you can rehearse the degraded modes.
