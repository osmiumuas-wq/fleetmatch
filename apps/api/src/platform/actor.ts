// The authenticated principal behind a request, plus RBAC helpers.

import { permissionsFor, type OrgType, type Permission, type Role } from '@fleetmatch/shared';
import type { TenantContext } from '../db/client.ts';
import { forbidden } from '../lib/errors.ts';

export interface Actor {
  kind: 'user' | 'apikey' | 'system';
  userId: string | null;
  name: string;
  orgId: string;
  orgType: OrgType;
  orgName: string;
  role: Role;
  membershipId: string | null;
  driverId: string | null;
  permissions: Set<Permission>;
  isPlatform: boolean;
  sessionId: string | null;
  apiKeyId: string | null;
  scopes: string[] | null;
  locale: string;
  ip: string | null;
}

export function buildActor(input: Omit<Actor, 'permissions' | 'isPlatform'> & { permissions?: Permission[] }): Actor {
  const perms = input.permissions ?? permissionsFor(input.orgType, input.role);
  return { ...input, permissions: new Set(perms), isPlatform: input.orgType === 'PLATFORM' };
}

export function tenantOf(actor: Actor): TenantContext {
  return { orgId: actor.orgId, userId: actor.userId, orgType: actor.orgType, platform: actor.isPlatform };
}

export function can(actor: Actor, perm: Permission): boolean {
  if (actor.scopes && actor.kind === 'apikey') {
    // API keys are limited to their scopes on top of the org role.
    const scope = perm.split(':')[0]!;
    if (!actor.scopes.includes(perm) && !actor.scopes.includes(`${scope}:*`) && !actor.scopes.includes('*')) return false;
  }
  return actor.permissions.has(perm);
}

export function requirePerm(actor: Actor, ...perms: Permission[]): void {
  if (!perms.some((p) => can(actor, p))) {
    throw forbidden(`Missing permission: ${perms.join(' or ')}`);
  }
}

export function requireOrgType(actor: Actor, ...types: OrgType[]): void {
  if (!types.includes(actor.orgType)) throw forbidden(`This action is only available to ${types.join('/')} organisations`);
}

export const SYSTEM_ACTOR_NAME = 'FleetMatch system';
