import { createHash } from 'node:crypto';

// Process-wide cache of zone lookups, so a read by zone name and the check
// before a write do not each cost an extra request. Cloudflare allows 1,200
// requests per 5 minutes per user; a zone's name and ID almost never change.
//
// Two kinds of entry, both per credential (a SHA-256 of the API token, never
// the token itself) and kept for ZONE_CACHE_TTL_MS:
// - name -> zone ID, from a lookup by name (or a listing, or a verified write);
// - (zone ID, name) verified, from verifyZone reading the zone by ID.
// Only successes are kept: a failed or "not found" lookup is dropped at once,
// so a zone added a moment later is found on the next call. Callers waiting
// on the same lookup share one request.
//
// A zone ID is never reused for another zone (a zone deleted and added again
// gets a new ID), so a stale entry can only make a request fail with 404 or
// 403, never reach another zone. runSpec drops the entries a call used when
// that happens, and runs the call again only when it is safe to (see spec.ts).

/** How long a zone lookup is kept: one hour. */
export const ZONE_CACHE_TTL_MS = 60 * 60 * 1000;

interface Entry {
  expires: number;
  value: Promise<string>;
  /** The zone ID once the lookup has succeeded. */
  settled?: string;
}

/** Most entries kept; past this the oldest are dropped, so memory stays bounded whatever the zones and tokens seen. */
export const ZONE_CACHE_MAX_ENTRIES = 5_000;

/** How often an insert also sweeps out expired entries. */
const SWEEP_EVERY_MS = 60 * 1000;

const cache = new Map<string, Entry>();
let nextSweep = 0;

/** Adds an entry, first dropping expired ones (at most once a minute) and, past the cap, the oldest. */
function store(key: string, entry: Entry): void {
  const now = Date.now();
  if (now >= nextSweep) {
    nextSweep = now + SWEEP_EVERY_MS;
    for (const [k, e] of cache) if (e.expires <= now) cache.delete(k);
  }
  cache.delete(key); // re-inserted at the end: Map order is insertion order, oldest first
  while (cache.size >= ZONE_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(key, entry);
}

/** Identifies a credential without keeping the token. */
export function credentialKey(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The cache as one tool call sees it: its credential, and the entries it took from the cache. */
export interface ZoneCacheScope {
  readonly cred: string;
  /** Zone names (lower case) whose cached entries this call used rather than loaded. */
  readonly hits: Set<string>;
}

export function newZoneCacheScope(token: string): ZoneCacheScope {
  return { cred: credentialKey(token), hits: new Set() };
}

const nameKey = (cred: string, name: string) => `${cred}|n|${name.toLowerCase()}`;
const verifiedPrefix = (cred: string, name: string) => `${cred}|v|${name.toLowerCase()}|`;
const verifiedKey = (cred: string, id: string, name: string) => `${verifiedPrefix(cred, name)}${id}`;

function fresh(key: string): Entry | undefined {
  const hit = cache.get(key);
  if (!hit) return undefined;
  if (hit.expires > Date.now()) return hit;
  cache.delete(key);
  return undefined;
}

function cached(scope: ZoneCacheScope, name: string, key: string, load: () => Promise<string>): Promise<string> {
  const hit = fresh(key);
  if (hit) {
    scope.hits.add(name.toLowerCase());
    return hit.value;
  }
  const value = load();
  const entry: Entry = { expires: Date.now() + ZONE_CACHE_TTL_MS, value };
  store(key, entry);
  value.then(
    (id) => {
      entry.settled = id;
    },
    () => {
      if (cache.get(key) === entry) cache.delete(key);
    }
  );
  return value;
}

/** The zone ID for a name: cached, or loaded (and kept only if the load succeeds). */
export function cachedZoneId(scope: ZoneCacheScope, name: string, load: () => Promise<string>): Promise<string> {
  return cached(scope, name, nameKey(scope.cred, name), load);
}

/**
 * True when this credential has already seen that `id` is the zone `name`
 * (a lookup by name that returned this ID). Counts as a hit.
 */
export function knownZoneId(scope: ZoneCacheScope, name: string, id: string): boolean {
  const hit = fresh(nameKey(scope.cred, name));
  if (hit?.settled !== id) return false;
  scope.hits.add(name.toLowerCase());
  return true;
}

/** Checks that `id` is `name` once per credential and hour: `load` does the check and rejects on a mismatch. */
export function cachedVerify(scope: ZoneCacheScope, name: string, id: string, load: () => Promise<string>): Promise<string> {
  return cached(scope, name, verifiedKey(scope.cred, id, name), load);
}

/** Records a name -> ID pair seen in a successful response (a listing, a zone read by ID, a new zone). */
export function rememberZone(scope: ZoneCacheScope, name: string, id: string): void {
  if (!name || !id) return;
  const key = nameKey(scope.cred, name);
  if (fresh(key) && cache.get(key)?.settled === undefined) return; // a lookup is in flight; let it finish
  store(key, { expires: Date.now() + ZONE_CACHE_TTL_MS, value: Promise.resolve(id), settled: id });
}

/** Drops everything cached for a zone name under one credential (zone created or deleted, or found stale). */
export function forgetZone(cred: string, name: string): void {
  cache.delete(nameKey(cred, name));
  const prefix = verifiedPrefix(cred, name);
  for (const key of [...cache.keys()]) if (key.startsWith(prefix)) cache.delete(key);
}

/** Drops the entries a call took from the cache. */
export function forgetHits(scope: ZoneCacheScope): void {
  for (const name of scope.hits) forgetZone(scope.cred, name);
  scope.hits.clear();
}

/** Empties the cache. For tests. */
export function clearZoneCache(): void {
  cache.clear();
  nextSweep = 0;
}

/** Entries held. For tests. */
export function zoneCacheSize(): number {
  return cache.size;
}

/** The cache keys. For tests (they hold a hash of the token, never the token). */
export function zoneCacheKeys(): string[] {
  return [...cache.keys()];
}
