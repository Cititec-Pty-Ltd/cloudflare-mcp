import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runWithToken } from '../client.js';
import { dispatchToolCall } from '../tools/index.js';
import {
  ZONE_CACHE_MAX_ENTRIES,
  ZONE_CACHE_TTL_MS,
  clearZoneCache,
  credentialKey,
  forgetZone,
  newZoneCacheScope,
  rememberZone,
  zoneCacheKeys,
  zoneCacheSize,
} from '../tools/zone-cache.js';
import { ACCOUNT_ID, RECORD_ID, ZONE, ZONE_ID, fail, jsonOf, ok, textOf } from './test-helpers.js';

const TOKEN = 'SECRET-TOKEN-abcdef0123456789';
const OTHER_TOKEN = 'OTHER-TOKEN-9876543210fedcba';
const NEW_ID = '99999999999999999999999999999999';
const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  clearZoneCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function call(name: string, args: Record<string, unknown> = {}, token = TOKEN) {
  return runWithToken(token, () => dispatchToolCall(name, args));
}

const methods = () =>
  fetchMock.mock.calls.map(([url, init]) => {
    const u = new URL(url as string);
    return `${String((init as RequestInit).method)} ${u.pathname.replace('/client/v4', '')}${u.search}`;
  });

const LOOKUP = '/zones?name=example.com.au&per_page=5';
const zoneGone = () => fail(404, [{ code: 7003, message: 'Could not route to /zones, perhaps your object identifier is invalid?' }]);
const settings = () => ok([{ id: 'ssl', value: 'full' }]);
const W = { zone_id: ZONE_ID, zone_name: 'example.com.au' };
const RECORD = { id: RECORD_ID, type: 'A', name: 'www.example.com.au', content: '192.0.2.10', ttl: 1, proxied: false };

describe('zone name -> ID cache', () => {
  it('two reads by name within the hour look the zone up once', async () => {
    fetchMock.mockResolvedValueOnce(ok([ZONE])).mockResolvedValueOnce(settings()).mockResolvedValueOnce(settings());
    jsonOf(await call('cloudflare_get_zone_settings', { zone: 'example.com.au' }));
    jsonOf(await call('cloudflare_get_zone_settings', { zone: 'Example.COM.au' }));
    expect(methods()).toEqual([`GET ${LOOKUP}`, `GET /zones/${ZONE_ID}/settings`, `GET /zones/${ZONE_ID}/settings`]);
  });

  it('looks the zone up again once the hour has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    fetchMock.mockImplementation((url: string) => Promise.resolve(url.includes('name=') ? ok([ZONE]) : settings()));
    await call('cloudflare_get_zone_settings', { zone: 'example.com.au' });
    vi.setSystemTime(Date.now() + ZONE_CACHE_TTL_MS - 1000);
    await call('cloudflare_get_zone_settings', { zone: 'example.com.au' });
    vi.setSystemTime(Date.now() + 2000);
    await call('cloudflare_get_zone_settings', { zone: 'example.com.au' });
    expect(methods().filter((m) => m.includes('name='))).toHaveLength(2);
  });

  it('calls at the same time share one lookup', async () => {
    let release: (r: Response) => void = () => undefined;
    fetchMock.mockImplementation((url: string) =>
      url.includes('name=') ? new Promise<Response>((r) => (release = r)) : Promise.resolve(settings())
    );
    const a = call('cloudflare_get_zone_settings', { zone: 'example.com.au' });
    const b = call('cloudflare_get_zone_settings', { zone: 'example.com.au' });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    release(ok([ZONE]));
    jsonOf(await a);
    jsonOf(await b);
    expect(methods().filter((m) => m.includes('name='))).toHaveLength(1);
  });

  it('does not share entries between tokens, and keys them by a hash, never the token', async () => {
    fetchMock.mockImplementation((url: string) => Promise.resolve(url.includes('name=') ? ok([ZONE]) : settings()));
    await call('cloudflare_get_zone_settings', { zone: 'example.com.au' }, TOKEN);
    await call('cloudflare_get_zone_settings', { zone: 'example.com.au' }, OTHER_TOKEN);
    await call('cloudflare_get_zone_settings', { zone: 'example.com.au' }, TOKEN);
    expect(methods().filter((m) => m.includes('name='))).toHaveLength(2);
    const keys = zoneCacheKeys().join(' ');
    expect(keys).not.toContain(TOKEN);
    expect(keys).not.toContain(OTHER_TOKEN);
    expect(keys).toContain(credentialKey(TOKEN));
    expect(keys).toContain(credentialKey(OTHER_TOKEN));
  });

  it('does not cache a zone that was not found, or a failed lookup', async () => {
    fetchMock.mockResolvedValueOnce(ok([])).mockResolvedValueOnce(fail(500, [{ code: 1000, message: 'boom' }]));
    expect((await call('cloudflare_get_zone_settings', { zone: 'example.com.au' })).structuredContent).toMatchObject({ error: 'not_found' });
    expect((await call('cloudflare_get_zone_settings', { zone: 'example.com.au' })).isError).toBe(true);
    expect(zoneCacheSize()).toBe(0);
    fetchMock.mockResolvedValueOnce(ok([ZONE])).mockResolvedValueOnce(settings());
    jsonOf(await call('cloudflare_get_zone_settings', { zone: 'example.com.au' }));
    expect(methods().filter((m) => m.includes('name='))).toHaveLength(3);
  });

  it('drops expired entries on a later insert, without a lookup of their key', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const scope = newZoneCacheScope(TOKEN);
    for (let i = 0; i < 1000; i++) rememberZone(scope, `zone${i}.example.com`, ZONE_ID);
    expect(zoneCacheSize()).toBe(1000);
    vi.setSystemTime(Date.now() + ZONE_CACHE_TTL_MS + 60_000);
    rememberZone(scope, 'new.example.com', ZONE_ID);
    expect(zoneCacheSize()).toBe(1);
  });

  it('keeps at most ZONE_CACHE_MAX_ENTRIES, dropping the oldest', () => {
    const scope = newZoneCacheScope(TOKEN);
    for (let i = 0; i <= ZONE_CACHE_MAX_ENTRIES; i++) rememberZone(scope, `zone${i}.example.com`, ZONE_ID);
    expect(zoneCacheSize()).toBe(ZONE_CACHE_MAX_ENTRIES);
    expect(zoneCacheKeys().some((k) => k.endsWith('|zone0.example.com'))).toBe(false);
    expect(zoneCacheKeys().some((k) => k.endsWith(`|zone${ZONE_CACHE_MAX_ENTRIES}.example.com`))).toBe(true);
  });

  it('a listing fills the cache', async () => {
    fetchMock.mockResolvedValueOnce(ok([ZONE])).mockResolvedValueOnce(settings());
    await call('cloudflare_list_zones', { search: 'example' });
    jsonOf(await call('cloudflare_get_zone_settings', { zone: 'example.com.au' }));
    expect(methods()).toEqual([`GET /zones?name=contains%3Aexample&page=1&per_page=50`, `GET /zones/${ZONE_ID}/settings`]);
  });
});

describe('stale cached zone ID', () => {
  it('a read drops the stale ID, looks the zone up again and retries once', async () => {
    fetchMock.mockResolvedValueOnce(ok([ZONE])).mockResolvedValueOnce(settings());
    await call('cloudflare_get_zone_settings', { zone: 'example.com.au' });
    // The zone was deleted and added again: the cached ID is gone, the name has a new ID.
    fetchMock
      .mockResolvedValueOnce(zoneGone())
      .mockResolvedValueOnce(ok([{ ...ZONE, id: NEW_ID }]))
      .mockResolvedValueOnce(settings());
    const out = jsonOf(await call('cloudflare_get_zone_settings', { zone: 'example.com.au' }));
    expect(out.zone_id).toBe(NEW_ID);
    expect(methods().slice(2)).toEqual([`GET /zones/${ZONE_ID}/settings`, `GET ${LOOKUP}`, `GET /zones/${NEW_ID}/settings`]);
    // The new ID is cached.
    fetchMock.mockResolvedValueOnce(settings());
    await call('cloudflare_get_zone_settings', { zone: 'example.com.au' });
    expect(methods().at(-1)).toBe(`GET /zones/${NEW_ID}/settings`);
  });

  it('retries only once, and not when the ID was looked up in the same call', async () => {
    fetchMock.mockResolvedValueOnce(ok([ZONE])).mockResolvedValueOnce(settings());
    await call('cloudflare_get_zone_settings', { zone: 'example.com.au' });
    fetchMock.mockResolvedValueOnce(zoneGone()).mockResolvedValueOnce(ok([ZONE])).mockResolvedValueOnce(zoneGone());
    const res = await call('cloudflare_get_zone_settings', { zone: 'example.com.au' });
    expect(res.structuredContent).toMatchObject({ error: 'not_found' });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('a 403 on a cached ID is treated the same way', async () => {
    fetchMock.mockResolvedValueOnce(ok([ZONE])).mockResolvedValueOnce(settings());
    await call('cloudflare_get_zone_settings', { zone: 'example.com.au' });
    fetchMock
      .mockResolvedValueOnce(fail(403, [{ code: 9109, message: 'Unauthorized to access requested resource' }]))
      .mockResolvedValueOnce(ok([{ ...ZONE, id: NEW_ID }]))
      .mockResolvedValueOnce(settings());
    expect(jsonOf(await call('cloudflare_get_zone_settings', { zone: 'example.com.au' })).zone_id).toBe(NEW_ID);
  });
});

describe('verifyZone cache', () => {
  it('two writes on the same zone check it once', async () => {
    fetchMock.mockResolvedValueOnce(ok(ZONE)).mockResolvedValueOnce(ok({ id: 'p' })).mockResolvedValueOnce(ok({ id: 'p' }));
    jsonOf(await call('cloudflare_purge_cache_everything', W));
    jsonOf(await call('cloudflare_purge_cache_everything', W));
    expect(methods()).toEqual([`GET /zones/${ZONE_ID}`, `POST /zones/${ZONE_ID}/purge_cache`, `POST /zones/${ZONE_ID}/purge_cache`]);
  });

  it('a lookup by name counts as a check of that ID', async () => {
    fetchMock.mockResolvedValueOnce(ok([ZONE])).mockResolvedValueOnce(settings()).mockResolvedValueOnce(ok({ id: 'p' }));
    await call('cloudflare_get_zone_settings', { zone: 'example.com.au' });
    jsonOf(await call('cloudflare_purge_cache_everything', W));
    expect(methods().at(-1)).toBe(`POST /zones/${ZONE_ID}/purge_cache`);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('a mismatch is not cached, and the other name does not borrow a check', async () => {
    fetchMock.mockResolvedValueOnce(ok({ ...ZONE, name: 'other.example.org' }));
    expect(textOf(await call('cloudflare_purge_cache_everything', W))).toMatch(/is other.example.org, not example.com.au/);
    fetchMock.mockResolvedValueOnce(ok({ ...ZONE, name: 'other.example.org' }));
    expect(textOf(await call('cloudflare_purge_cache_everything', W))).toMatch(/Nothing was changed/);
    expect(methods()).toEqual([`GET /zones/${ZONE_ID}`, `GET /zones/${ZONE_ID}`]);
  });

  it('a change that fails on a cached check is never retried, and the check is dropped', async () => {
    fetchMock.mockResolvedValueOnce(ok(ZONE)).mockResolvedValueOnce(ok({ id: 'p' }));
    await call('cloudflare_purge_cache_everything', W);
    fetchMock.mockResolvedValueOnce(zoneGone());
    const res = await call('cloudflare_purge_cache_everything', W);
    expect(res.structuredContent).toMatchObject({ error: 'not_found' });
    expect(methods().slice(2)).toEqual([`POST /zones/${ZONE_ID}/purge_cache`]);
    // The next write checks the zone again.
    fetchMock.mockResolvedValueOnce(zoneGone());
    await call('cloudflare_purge_cache_everything', W);
    expect(methods().at(-1)).toBe(`GET /zones/${ZONE_ID}`);
  });

  it('a write that fails before its change (the record check) re-checks the zone and runs once more', async () => {
    fetchMock.mockResolvedValueOnce(ok(ZONE)).mockResolvedValueOnce(ok({ id: 'p' }));
    await call('cloudflare_purge_cache_everything', W);
    fetchMock
      .mockResolvedValueOnce(zoneGone()) // record read on the cached check
      .mockResolvedValueOnce(zoneGone()); // the zone check, run again: the zone is gone
    const res = await call('cloudflare_delete_dns_record', { ...W, record_id: RECORD_ID, name: 'www', type: 'A' });
    expect(res.structuredContent).toMatchObject({ error: 'not_found' });
    expect(methods().slice(2)).toEqual([`GET /zones/${ZONE_ID}/dns_records/${RECORD_ID}`, `GET /zones/${ZONE_ID}`]);
    expect(methods().some((m) => m.startsWith('DELETE'))).toBe(false);
  });

  it('a record that is really missing is reported after one re-check, and nothing is changed', async () => {
    fetchMock.mockResolvedValueOnce(ok(ZONE)).mockResolvedValueOnce(ok({ id: 'p' }));
    await call('cloudflare_purge_cache_everything', W);
    fetchMock
      .mockResolvedValueOnce(fail(404, [{ code: 81044, message: 'Record does not exist.' }]))
      .mockResolvedValueOnce(ok(ZONE))
      .mockResolvedValueOnce(fail(404, [{ code: 81044, message: 'Record does not exist.' }]));
    const res = await call('cloudflare_update_dns_record', { ...W, record_id: RECORD_ID, current_name: 'www', ttl: 300 });
    expect(textOf(res)).toMatch(/81044/);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(methods().some((m) => m.startsWith('PATCH'))).toBe(false);
  });

  it('a write after a successful re-check sends its change once', async () => {
    fetchMock.mockResolvedValueOnce(ok(ZONE)).mockResolvedValueOnce(ok({ id: 'p' }));
    await call('cloudflare_purge_cache_everything', W);
    fetchMock
      .mockResolvedValueOnce(fail(403, [{ code: 9109, message: 'Unauthorized to access requested resource' }]))
      .mockResolvedValueOnce(ok(ZONE))
      .mockResolvedValueOnce(ok(RECORD))
      .mockResolvedValueOnce(ok({ ...RECORD, ttl: 300 }));
    jsonOf(await call('cloudflare_update_dns_record', { ...W, record_id: RECORD_ID, current_name: 'www', ttl: 300 }));
    expect(methods().filter((m) => m.startsWith('PATCH'))).toHaveLength(1);
  });
});

describe('zone creation and deletion', () => {
  it('creating a zone replaces the cached entry for that name', async () => {
    fetchMock.mockResolvedValueOnce(ok([ZONE])).mockResolvedValueOnce(settings());
    await call('cloudflare_get_zone_settings', { zone: 'example.com.au' });
    fetchMock.mockResolvedValueOnce(ok({ ...ZONE, id: NEW_ID, status: 'pending' }));
    jsonOf(await call('cloudflare_create_zone', { zone_name: 'example.com.au', account_id: ACCOUNT_ID }));
    fetchMock.mockResolvedValueOnce(settings());
    expect(jsonOf(await call('cloudflare_get_zone_settings', { zone: 'example.com.au' })).zone_id).toBe(NEW_ID);
    expect(methods().filter((m) => m.includes('name='))).toHaveLength(1);
  });

  it('a failed create still drops the cached entry for that name', async () => {
    fetchMock.mockResolvedValueOnce(ok([ZONE])).mockResolvedValueOnce(settings());
    await call('cloudflare_get_zone_settings', { zone: 'example.com.au' });
    fetchMock.mockRejectedValueOnce(Object.assign(new Error('socket hang up'), { name: 'TypeError' }));
    expect((await call('cloudflare_create_zone', { zone_name: 'example.com.au', account_id: ACCOUNT_ID })).isError).toBe(true);
    fetchMock.mockResolvedValueOnce(ok([{ ...ZONE, id: NEW_ID }])).mockResolvedValueOnce(settings());
    expect(jsonOf(await call('cloudflare_get_zone_settings', { zone: 'example.com.au' })).zone_id).toBe(NEW_ID);
  });

  it('forgetting a zone (the hook for a zone delete) drops its name and check entries for that token only', async () => {
    fetchMock.mockImplementation((url: string, init: RequestInit) =>
      Promise.resolve(url.includes('name=') ? ok([ZONE]) : init.method === 'GET' ? ok(ZONE) : ok({ id: 'p' }))
    );
    await call('cloudflare_purge_cache_everything', W, TOKEN);
    await call('cloudflare_list_dns_records', { zone: 'example.com.au' }, TOKEN);
    await call('cloudflare_list_dns_records', { zone: 'example.com.au' }, OTHER_TOKEN);
    expect(zoneCacheSize()).toBe(3);
    forgetZone(credentialKey(TOKEN), 'Example.com.au');
    expect(zoneCacheSize()).toBe(1);
    fetchMock.mockClear();
    await call('cloudflare_list_dns_records', { zone: 'example.com.au' }, TOKEN);
    expect(methods()[0]).toBe(`GET ${LOOKUP}`);
  });
});
