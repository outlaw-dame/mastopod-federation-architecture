import { describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { DefaultPublicSearchService } from '../queries/PublicSearchService.js';
import { HybridQueryBuilder } from '../queries/HybridQueryBuilder.js';

const hit = (id: string, score: number, time = 1797000000000) => ({
  _id: id, _score: score, sort: [score, time, id],
});
const response = (...hits: ReturnType<typeof hit>[]) => ({
  body: { timed_out: false, _shards: { failed: 0 }, hits: { hits } },
});
function fixture() {
  const backend = { search: vi.fn(async (_params: Record<string, unknown>) =>
    response(hit('public-first', 3), hit('withdrawn-private-id', 2), hit('public-next', 1))) };
  const readEligibility = vi.fn(async (ids: readonly string[]) =>
    new Map(ids.map(id => [id, !id.startsWith('withdrawn')])));
  let clock = 1797000000000;
  const service = new DefaultPublicSearchService(backend, new HybridQueryBuilder(), {
    cursorKey: randomBytes(32), readEligibility, now: () => clock,
  });
  return { service, backend, readEligibility, advance: (ms: number) => { clock += ms; } };
}

describe('public lexical search boundary', () => {
  it('uses the active lexical mapping, current eligibility and a confidential continuation', async () => {
    const { service, backend, readEligibility } = fixture();
    const request = { query: 'Papel', limit: 2, tags: ['Tech'], langs: ['EN'] };
    const page = await service.search(request);
    expect(page.results).toEqual([{ stableDocId: 'public-first', score: 3 }]);
    expect(page.cursor).toBeTruthy();
    expect(Buffer.from(page.cursor!, 'base64url').toString('utf8')).not.toContain('withdrawn-private-id');
    expect(readEligibility).toHaveBeenCalledWith(['public-first', 'withdrawn-private-id'], expect.any(AbortSignal));
    expect(backend.search).toHaveBeenCalledWith(expect.objectContaining({
      index: 'public-content-v1', allow_partial_search_results: false,
      body: expect.objectContaining({
        _source: false, size: 3,
        query: { bool: { must: [expect.objectContaining({ multi_match: expect.objectContaining({ query: 'Papel' }) })],
          filter: [{ term: { isDeleted: false } }, { terms: { langs: ['en'] } }, { terms: { tags: ['tech'] } }],
          must_not: [{ term: { hashtagOnly: true } }] } },
        sort: [{ _score: 'desc' }, { createdAt: 'desc' }, { stableDocId: 'asc' }],
      }),
    }));
    backend.search.mockResolvedValueOnce(response(hit('public-next', 1)));
    expect(await service.search({ ...request, cursor: page.cursor })).toEqual({ results: [{ stableDocId: 'public-next', score: 1 }] });
    expect(backend.search.mock.calls[1]![0]).toMatchObject({ body: { search_after: [2, 1797000000000, 'withdrawn-private-id'] } });
  });

  it('looks for a language under the code posts are indexed with', async () => {
    const { service, backend } = fixture();
    await service.search({ query: 'Papel', limit: 2, langs: ['pt-BR', 'nb', 'not a language'] });
    expect(backend.search.mock.calls[0]![0]).toMatchObject({
      body: { query: { bool: { filter: [{ term: { isDeleted: false } }, { terms: { langs: ['no', 'not a language', 'pt'] } }] } } },
    });
  });

  it('does not accept cross-query, tampered or expired cursors', async () => {
    const { service, backend, advance } = fixture();
    const request = { query: 'Papel', limit: 2 };
    const page = await service.search(request);
    const token = page.cursor!;
    const tampered = (token[0] === 'A' ? 'B' : 'A') + token.slice(1);
    await expect(service.search({ ...request, query: 'other', cursor: token })).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(service.search({ ...request, cursor: tampered })).rejects.toMatchObject({ code: 'invalid_request' });
    advance(600001);
    await expect(service.search({ ...request, cursor: token })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(backend.search).toHaveBeenCalledTimes(1);
  });

  it('refuses invalid requests and unavailable vector modes before querying', async () => {
    const { service, backend } = fixture();
    for (const input of [{ query: '', limit: 2 }, { query: 'x', limit: 101 }, { query: 'x', limit: 1, tags: [''] }])
      await expect(service.search(input)).rejects.toMatchObject({ code: 'invalid_request' });
    await expect(service.search({ query: 'x', limit: 2, mode: 'hybrid' })).rejects.toMatchObject({ code: 'unsupported_mode' });
    expect(backend.search).not.toHaveBeenCalled();
  });

  it('distinguishes a genuinely empty search from partial or unverified retrieval', async () => {
    const { service, backend, readEligibility } = fixture();
    backend.search.mockResolvedValueOnce(response());
    expect(await service.search({ query: 'x', limit: 2 })).toEqual({ results: [] });
    expect(readEligibility).not.toHaveBeenCalled();
    backend.search.mockResolvedValueOnce({ body: { ...response().body, timed_out: true } });
    await expect(service.search({ query: 'x', limit: 2 })).rejects.toMatchObject({ code: 'unavailable' });
    readEligibility.mockResolvedValueOnce(new Map([['public-first', true]]));
    await expect(service.search({ query: 'x', limit: 2 })).rejects.toMatchObject({ code: 'unavailable' });
    readEligibility.mockRejectedValueOnce(new Error('authority offline'));
    await expect(service.search({ query: 'x', limit: 2 })).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('returns a continuation even when a whole candidate page is excluded', async () => {
    const { service, backend, readEligibility } = fixture();
    readEligibility.mockResolvedValueOnce(new Map([['public-first', false], ['withdrawn-private-id', false]]));
    const result = await service.search({ query: 'x', limit: 2 });
    expect(result.results).toEqual([]);
    expect(result.cursor).toBeTruthy();
    expect(backend.search).toHaveBeenCalledTimes(1);
  });
});
