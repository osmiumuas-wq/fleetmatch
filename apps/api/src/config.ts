// Runtime configuration from environment variables with safe development defaults.
// Production refuses to boot with development secrets.

import { createHash } from 'node:crypto';

function env(name: string, fallback?: string): string | undefined {
  const v = process.env[name];
  return v === undefined || v === '' ? fallback : v;
}

function bool(name: string, fallback: boolean): boolean {
  const v = env(name);
  if (v === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

const nodeEnv = env('NODE_ENV', 'development')!;
const isProd = nodeEnv === 'production';
const isTest = nodeEnv === 'test' || !!process.env.VITEST;

const DEV_MASTER_KEY = createHash('sha256').update('fleetmatch-dev-only-master-key').digest('hex');
const DEV_PEPPER = 'fleetmatch-dev-only-pepper';

export interface Config {
  env: string;
  isProd: boolean;
  isTest: boolean;
  port: number;
  host: string;
  databaseUrl: string;
  appBaseUrl: string;
  apiBaseUrl: string;
  piiMasterKeyHex: string;
  tokenPepper: string;
  exposeDevSecrets: boolean; // returns OTPs/PINs in API responses — never in production
  publicDemo: boolean; // public demo site: shows OTPs only for the seeded demo driver phones
  seedDemo: boolean;
  simulator: boolean;
  workers: boolean;
  storageDir: string;
  webDistDir: string | undefined;
  corsOrigins: string[];
  rateLimitPerMinute: number;
  sessionTtlDays: number;
  quoteLockTtlSec: number;
  platformTakeRateBps: number;
  platformGstRegime: 'GTA_FCM_18' | 'GTA_RCM_5' | 'GTA_FCM_5';
  logLevel: string;
}

// Accepts a 64-hex-char key, or a passphrase of at least 32 characters (hashed to 32 bytes) so hosts that
// generate random secrets (e.g. Render generateValue) work without a conversion step.
function masterKey(raw: string): string {
  if (/^[0-9a-f]{64}$/i.test(raw)) return raw;
  if (raw.length < 32) throw new Error('PII_MASTER_KEY must be 64 hex chars or a passphrase of at least 32 characters');
  return createHash('sha256').update(raw).digest('hex');
}

export function loadConfig(overrides: Partial<Config> = {}): Config {
  // Public URL injected by the host (Render) when not configured explicitly.
  const external = env('RENDER_EXTERNAL_URL');
  const cfg: Config = {
    env: nodeEnv,
    isProd,
    isTest,
    port: Number(env('PORT', '4000')),
    host: env('HOST', '0.0.0.0')!,
    databaseUrl: env('DATABASE_URL', isTest ? 'memory://' : 'pglite://.data/pgdata')!,
    appBaseUrl: env('APP_BASE_URL', external ?? 'http://localhost:5173')!,
    apiBaseUrl: env('API_BASE_URL', external ?? 'http://localhost:4000')!,
    piiMasterKeyHex: masterKey(env('PII_MASTER_KEY', DEV_MASTER_KEY)!),
    tokenPepper: env('TOKEN_PEPPER', DEV_PEPPER)!,
    exposeDevSecrets: bool('EXPOSE_DEV_SECRETS', !isProd),
    publicDemo: bool('PUBLIC_DEMO', false),
    seedDemo: bool('SEED_DEMO', !isProd && !isTest),
    simulator: bool('SIMULATOR', !isProd && !isTest),
    workers: bool('WORKERS', !isTest),
    storageDir: env('STORAGE_DIR', '.data/files')!,
    webDistDir: env('WEB_DIST_DIR'),
    corsOrigins: (env('CORS_ORIGINS', external ?? 'http://localhost:5173,http://127.0.0.1:5173') ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    rateLimitPerMinute: Number(env('RATE_LIMIT_PER_MINUTE', '600')),
    sessionTtlDays: Number(env('SESSION_TTL_DAYS', '30')),
    quoteLockTtlSec: Math.min(600, Number(env('QUOTE_LOCK_TTL_SECONDS', '300'))),
    platformTakeRateBps: Number(env('PLATFORM_TAKE_RATE_BPS', '700')),
    platformGstRegime: (env('PLATFORM_GST_REGIME', 'GTA_FCM_18') as Config['platformGstRegime']),
    logLevel: env('LOG_LEVEL', isTest ? 'silent' : 'info')!,
    ...overrides,
  };
  if (cfg.isProd) {
    if (cfg.piiMasterKeyHex === DEV_MASTER_KEY || cfg.tokenPepper === DEV_PEPPER) {
      throw new Error('Refusing to start: PII_MASTER_KEY and TOKEN_PEPPER must be set in production');
    }
    if (cfg.exposeDevSecrets) throw new Error('Refusing to start: EXPOSE_DEV_SECRETS must be false in production');
  }
  if (!/^[0-9a-f]{64}$/i.test(cfg.piiMasterKeyHex)) throw new Error('PII_MASTER_KEY must be 32 bytes of hex');
  return cfg;
}
