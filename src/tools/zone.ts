import { CloudflareApiError } from '../types.js';
import type { Api, ParamSpec } from './spec.js';
import { ID32, MismatchError, asList, pick } from './shared.js';
import { cachedVerify, cachedZoneId, forgetZone, knownZoneId, rememberZone } from './zone-cache.js';

export interface ZoneRef {
  id: string;
  name: string;
  /** The zone object, when it was fetched. */
  zone?: Record<string, unknown>;
}

export const ZONE: ParamSpec = {
  type: 'zone',
  required: true,
  description: 'The zone: its name (example.com.au) or its 32-character zone ID.',
};

export const ZONE_ID: ParamSpec = {
  type: 'id',
  required: true,
  description: 'The zone ID (32 hex characters, from cloudflare_get_zone or cloudflare_list_zones).',
};

export const ZONE_NAME: ParamSpec = {
  type: 'domain',
  required: true,
  description:
    'The zone name (example.com.au). Checked against zone_id before anything is changed, so the approver sees which domain this is.',
};

function notFound(ref: string): CloudflareApiError {
  return new CloudflareApiError(
    `No Cloudflare zone named ${ref} in any account this token can see. Its DNS may be hosted elsewhere ` +
      '(for a domain registered through Cititec, synergy_get_domain shows its name servers), or the zone is in an ' +
      'account the token does not include.',
    404
  );
}

/** Reads a zone by ID or name. One request, never cached (the caller wants the zone itself). */
export async function resolveZone(api: Api, ref: string): Promise<ZoneRef> {
  if (ID32.test(ref)) {
    const { result } = await api.get(`/zones/${ref}`);
    const z = (result ?? {}) as Record<string, unknown>;
    const name = String(z.name ?? '');
    if (api.zoneCache && name) rememberZone(api.zoneCache, name, ref);
    return { id: ref, name, zone: z };
  }
  const { result } = await api.get('/zones', { name: ref, per_page: 5 });
  const match = asList(result).find((z) => String(z.name).toLowerCase() === ref);
  if (!match || typeof match.id !== 'string') throw notFound(ref);
  if (api.zoneCache) rememberZone(api.zoneCache, ref, match.id);
  return { id: match.id, name: ref, zone: match };
}

/**
 * The zone ID without a request when an ID was given; by name, from the zone
 * cache (one request per credential and hour) or looked up.
 */
export async function zoneIdOf(api: Api, ref: string): Promise<string> {
  if (ID32.test(ref)) return ref;
  if (!api.zoneCache) return (await resolveZone(api, ref)).id;
  return cachedZoneId(api.zoneCache, ref, async () => (await resolveZone(api, ref)).id);
}

/**
 * The zone's ID and name. By name, the name is the ref and the ID may come
 * from the cache; by ID, the zone is read (one request) for its name.
 */
export async function zoneIdAndName(api: Api, ref: string): Promise<{ id: string; name: string }> {
  if (ID32.test(ref)) {
    const z = await resolveZone(api, ref);
    return { id: z.id, name: z.name.toLowerCase() };
  }
  return { id: await zoneIdOf(api, ref), name: ref };
}

/**
 * Before a write: checks that zone_id is the zone the proposal named. A
 * mismatch stops the write (MismatchError), so a wrong ID cannot change
 * another client's zone.
 *
 * A successful check is cached per credential for an hour (as is a lookup by
 * name that returned this ID). That is safe because a zone ID is never given
 * to another zone: a cached check can only be stale if the zone was deleted,
 * and then the change itself fails (404/403) without changing anything.
 */
export async function verifyZone(api: Api, zoneId: string, zoneName: string): Promise<ZoneRef> {
  const check = async (): Promise<ZoneRef> => {
    const z = await resolveZone(api, zoneId);
    if (z.name.toLowerCase() !== zoneName) {
      throw new MismatchError(`Zone ${zoneId} is ${z.name || '(unknown)'}, not ${zoneName}.`);
    }
    return z;
  };
  const scope = api.zoneCache;
  if (!scope) return check();
  if (knownZoneId(scope, zoneName, zoneId)) return { id: zoneId, name: zoneName };
  await cachedVerify(scope, zoneName, zoneId, async () => (await check()).id);
  return { id: zoneId, name: zoneName };
}

/** Drops the cached lookups for a zone name (after the zone is created or deleted). */
export function forgetZoneName(api: Api, name: string): void {
  if (api.zoneCache) forgetZone(api.zoneCache.cred, name);
}

/** Records the name -> ID pairs in a successful zone listing. */
export function rememberZones(api: Api, zones: Record<string, unknown>[]): void {
  if (!api.zoneCache) return;
  for (const z of zones) {
    if (typeof z.id === 'string' && ID32.test(z.id) && typeof z.name === 'string') rememberZone(api.zoneCache, z.name, z.id);
  }
}

export function zoneSummary(z: Record<string, unknown>): Record<string, unknown> {
  const account = z.account as Record<string, unknown> | undefined;
  const plan = z.plan as Record<string, unknown> | undefined;
  return {
    ...pick(z, ['id', 'name', 'status', 'paused', 'type', 'development_mode', 'name_servers', 'original_name_servers']),
    ...(account ? { account: pick(account, ['id', 'name']) } : {}),
    ...(plan?.name ? { plan: plan.name } : {}),
    ...pick(z, ['activated_on', 'modified_on']),
  };
}
