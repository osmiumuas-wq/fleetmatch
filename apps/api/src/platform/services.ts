// Process-wide service container. Initialised once by buildApp(); modules import `S`.

import type { FastifyBaseLogger } from 'fastify';
import type { Config } from '../config.ts';
import type { Database } from '../db/client.ts';
import type { Adapters } from '../adapters/ports.ts';

export interface Services {
  cfg: Config;
  db: Database;
  log: FastifyBaseLogger;
  adapters: Adapters;
  platformOrgId: string;
}

export const S = {} as Services;

export function initServices(s: Services) {
  Object.assign(S, s);
}
