import { afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../utils/logger.js';
import { fetchWithRateLimitRetry, routeTemplate } from '../rate-limit.js';

describe('routeTemplate', () => {
  it('keeps the call and hides record IDs and the query', () => {
    expect(routeTemplate('GET /zones/abc123/dns_records/def456?name=x')).toBe(
      'GET /zones/{param}/dns_records/{param}'
    );
  });
});

describe('a rate-limited response whose body cannot be cancelled', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('is still retried, and the failure is recorded without its message', async () => {
    const limited = new Response('{}', { status: 429, headers: { 'Retry-After': '0' } });
    vi.spyOn(limited.body!, 'cancel').mockRejectedValue(new TypeError('private detail'));
    const fetchMock = vi.fn().mockResolvedValueOnce(limited).mockResolvedValueOnce(new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const log = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);

    const res = await fetchWithRateLimitRetry('https://example.com', 'GET /zones', true, () => ({}));

    expect(res.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).toContain('TypeError');
    expect(logged).not.toContain('private detail');
  });
});
