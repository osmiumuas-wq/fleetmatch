import { StrictMode, Suspense, lazy, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { createBrowserRouter, Navigate, RouterProvider, useLocation } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import './styles.css';
import { AuthProvider, homeFor, useAuth } from './lib/auth';
import { Loading, ToastProvider } from './components/ui';
import { AppShell } from './components/shell';

const Landing = lazy(() => import('./pages/Landing'));
const Login = lazy(() => import('./pages/Login'));
const Signup = lazy(() => import('./pages/Signup'));
const ShipperHome = lazy(() => import('./pages/shipper/ShipperHome'));
const NewShipment = lazy(() => import('./pages/shipper/NewShipment'));
const Shipments = lazy(() => import('./pages/shipper/Shipments'));
const ShipmentDetail = lazy(() => import('./pages/shipper/ShipmentDetail'));
const Contracts = lazy(() => import('./pages/shipper/Contracts'));
const Rfqs = lazy(() => import('./pages/common/Rfqs'));
const RfqDetail = lazy(() => import('./pages/common/RfqDetail'));
const CarrierHome = lazy(() => import('./pages/carrier/CarrierHome'));
const LoadBoard = lazy(() => import('./pages/carrier/LoadBoard'));
const Dispatch = lazy(() => import('./pages/carrier/Dispatch'));
const Fleet = lazy(() => import('./pages/carrier/Fleet'));
const Backhaul = lazy(() => import('./pages/carrier/Backhaul'));
const PartnerHome = lazy(() => import('./pages/partner/PartnerHome'));
const PartnerOrders = lazy(() => import('./pages/partner/PartnerOrders'));
const Listings = lazy(() => import('./pages/partner/Listings'));
const Tower = lazy(() => import('./pages/ops/Tower'));
const ComplianceDesk = lazy(() => import('./pages/ops/ComplianceDesk'));
const RiskCentre = lazy(() => import('./pages/ops/RiskCentre'));
const OpsFinance = lazy(() => import('./pages/ops/OpsFinance'));
const Orgs = lazy(() => import('./pages/ops/Orgs'));
const Intelligence = lazy(() => import('./pages/ops/Intelligence'));
const Continuity = lazy(() => import('./pages/ops/Continuity'));
const AuditLog = lazy(() => import('./pages/ops/AuditLog'));
const TripDetail = lazy(() => import('./pages/common/TripDetail'));
const Trips = lazy(() => import('./pages/common/Trips'));
const Finance = lazy(() => import('./pages/common/Finance'));
const Disputes = lazy(() => import('./pages/common/Disputes'));
const DisputeDetail = lazy(() => import('./pages/common/DisputeDetail'));
const Analytics = lazy(() => import('./pages/common/Analytics'));
const Services = lazy(() => import('./pages/common/Services'));
const ServiceDetail = lazy(() => import('./pages/common/ServiceDetail'));
const Support = lazy(() => import('./pages/common/Support'));
const TicketDetail = lazy(() => import('./pages/common/TicketDetail'));
const Settings = lazy(() => import('./pages/common/Settings'));
const DriverApp = lazy(() => import('./pages/driver/DriverApp'));
const PaperworkHub = lazy(() => import('./pages/common/PaperworkHub'));
const EximJobs = lazy(() => import('./pages/common/EximJobs'));
const EximDetail = lazy(() => import('./pages/common/EximDetail'));
const Tolls = lazy(() => import('./pages/carrier/Tolls'));
const ComplianceCenter = lazy(() => import('./pages/carrier/ComplianceCenter'));
const Economics = lazy(() => import('./pages/carrier/Economics'));
const Safety = lazy(() => import('./pages/carrier/Safety'));
const Detention = lazy(() => import('./pages/common/Detention'));
const Tyres = lazy(() => import('./pages/carrier/Tyres'));
const FleetHealth = lazy(() => import('./pages/carrier/FleetHealth'));
const Docks = lazy(() => import('./pages/shipper/Docks'));

const qc = new QueryClient({ defaultOptions: { queries: { staleTime: 10_000, retry: 1, refetchOnWindowFocus: false } } });

function RequireAuth({ children }: { children: ReactNode }) {
  const { me, loading } = useAuth();
  const loc = useLocation();
  if (loading) return <Loading label="Signing you in…" className="h-full" />;
  if (!me) return <Navigate to={`/login?next=${encodeURIComponent(loc.pathname)}`} replace />;
  if (me.role === 'DRIVER' && loc.pathname.startsWith('/app')) return <Navigate to="/driver" replace />;
  return <>{children}</>;
}

function Home() {
  const { me, loading } = useAuth();
  if (loading) return <Loading className="h-full" />;
  return me ? <Navigate to={homeFor(me)} replace /> : <Landing />;
}

const s = (el: ReactNode) => <Suspense fallback={<Loading />}>{el}</Suspense>;

// Pages shared by every portal, mounted under each portal prefix.
const shared = [
  { path: 'trips', element: s(<Trips />) },
  { path: 'trips/:id', element: s(<TripDetail />) },
  { path: 'finance', element: s(<Finance />) },
  { path: 'disputes', element: s(<Disputes />) },
  { path: 'disputes/:id', element: s(<DisputeDetail />) },
  { path: 'analytics', element: s(<Analytics />) },
  { path: 'services', element: s(<Services />) },
  { path: 'services/:id', element: s(<ServiceDetail />) },
  { path: 'support', element: s(<Support />) },
  { path: 'support/:id', element: s(<TicketDetail />) },
  { path: 'settings', element: s(<Settings />) },
  { path: 'paperwork', element: s(<PaperworkHub />) },
  { path: 'detention', element: s(<Detention />) },
  { path: 'exim', element: s(<EximJobs />) },
  { path: 'exim/:id', element: s(<EximDetail />) },
];

const router = createBrowserRouter([
  { path: '/', element: s(<Home />) },
  { path: '/login', element: s(<Login />) },
  { path: '/signup', element: s(<Signup />) },
  { path: '/driver/*', element: s(<DriverApp />) },
  {
    path: '/app',
    element: (
      <RequireAuth>
        <AppShell />
      </RequireAuth>
    ),
    children: [
      { index: true, element: <Home /> },
      { path: 'shipper', children: [{ index: true, element: s(<ShipperHome />) }, { path: 'new', element: s(<NewShipment />) }, { path: 'shipments', element: s(<Shipments />) }, { path: 'shipments/:id', element: s(<ShipmentDetail />) }, { path: 'contracts', element: s(<Contracts />) }, { path: 'rfqs', element: s(<Rfqs />) }, { path: 'rfqs/:id', element: s(<RfqDetail />) }, { path: 'docks', element: s(<Docks />) }, ...shared] },
      { path: 'carrier', children: [{ index: true, element: s(<CarrierHome />) }, { path: 'loads', element: s(<LoadBoard />) }, { path: 'dispatch', element: s(<Dispatch />) }, { path: 'fleet', element: s(<Fleet />) }, { path: 'backhaul', element: s(<Backhaul />) }, { path: 'tolls', element: s(<Tolls />) }, { path: 'compliance', element: s(<ComplianceCenter />) }, { path: 'economics', element: s(<Economics />) }, { path: 'safety', element: s(<Safety />) }, { path: 'tyres', element: s(<Tyres />) }, { path: 'health', element: s(<FleetHealth />) }, { path: 'rfqs', element: s(<Rfqs />) }, { path: 'rfqs/:id', element: s(<RfqDetail />) }, { path: 'shipments/:id', element: s(<ShipmentDetail />) }, ...shared] },
      { path: 'partner', children: [{ index: true, element: s(<PartnerHome />) }, { path: 'orders', element: s(<PartnerOrders />) }, { path: 'listings', element: s(<Listings />) }, ...shared] },
      {
        path: 'ops',
        children: [
          { index: true, element: s(<Tower />) },
          { path: 'compliance', element: s(<ComplianceDesk />) },
          { path: 'risk', element: s(<RiskCentre />) },
          { path: 'finance', element: s(<OpsFinance />) },
          { path: 'orgs', element: s(<Orgs />) },
          { path: 'intelligence', element: s(<Intelligence />) },
          { path: 'continuity', element: s(<Continuity />) },
          { path: 'audit', element: s(<AuditLog />) },
          { path: 'shipments/:id', element: s(<ShipmentDetail />) },
          ...shared,
        ],
      },
    ],
  },
  { path: '*', element: <Navigate to="/" replace /> },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={qc}>
      <AuthProvider>
        <ToastProvider>
          <RouterProvider router={router} />
        </ToastProvider>
      </AuthProvider>
    </QueryClientProvider>
  </StrictMode>,
);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => void navigator.serviceWorker.register('/sw.js').catch(() => undefined));
}
