import { describe, expect, it, vi } from 'vitest';
import {
  normalizeSearchBackendEnvironment,
  resolveSearchBackend,
} from '../../config/v6-config.js';
import { DefaultOpenSearchAuthorClient, DefaultOpenSearchClient } from '../writer/OpenSearchClient.js';
import { createSearchIndexerService } from '../service/SearchIndexerService.js';
import type { SearchBackend } from '../../config/v6-config.js';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

describe('OS3 search runtime policy', () => {
  it('defaults to OpenSearch and rejects obsolete or invalid runtime modes', () => {
    expect(resolveSearchBackend(undefined)).toBe('opensearch');
    expect(resolveSearchBackend('opensearch')).toBe('opensearch');
    for (const value of ['garbage', '', 'qdrant', 'dual', ' OpenSearch '])
      expect(() => resolveSearchBackend(value)).toThrow('Unsupported SEARCH_BACKEND');
  });

  it('normalizes only the supported runtime and never silently changes a legacy override', () => {
    const original = process.env['SEARCH_BACKEND'];
    try {
      delete process.env['SEARCH_BACKEND'];
      expect(normalizeSearchBackendEnvironment()).toBe('opensearch');
      expect(process.env['SEARCH_BACKEND']).toBe('opensearch');

      for (const value of ['invalid', 'qdrant', 'dual']) {
        process.env['SEARCH_BACKEND'] = value;
        expect(() => normalizeSearchBackendEnvironment()).toThrow('Unsupported SEARCH_BACKEND');
        expect(process.env['SEARCH_BACKEND']).toBe(value);
      }
    } finally {
      if (original === undefined) delete process.env['SEARCH_BACKEND'];
      else process.env['SEARCH_BACKEND'] = original;
    }
  });

  it('rejects unsupported programmatic backend overrides before starting clients', () => {
    for (const value of ['dual', 'qdrant', 'invalid'])
      expect(() => createSearchIndexerService({ searchBackend: value as SearchBackend }))
        .toThrow('Search indexer requires the OpenSearch runtime');
  });

  it('keeps experimental Qdrant constructors out of the live entrypoint and indexer', async () => {
    const root = process.cwd();
    const [entrypoint, indexer] = await Promise.all([
      readFile(resolve(root, 'src/index.ts'), 'utf8'),
      readFile(resolve(root, 'src/search/service/SearchIndexerService.ts'), 'utf8'),
    ]);
    expect(entrypoint).toContain('searchBackend: resolveSearchBackend(');
    for (const source of [entrypoint, indexer]) {
      expect(source).not.toMatch(/from ["'][^"']*Qdrant/);
      expect(source).not.toContain('NoopPublicAuthorStore');
    }
  });

  it('does not force an OpenSearch refresh for normal content mutations', async () => {
    const update = vi.fn(async (_args: Record<string, unknown>) => ({ body: {} }));
    const deleteDocument = vi.fn(async (_args: Record<string, unknown>) => ({ body: {} }));
    const deleteByQuery = vi.fn();
    const refresh = vi.fn();
    const client = {
      update,
      delete: deleteDocument,
      deleteByQuery,
      indices: { refresh },
    };
    const store = new DefaultOpenSearchClient(client as any);

    await store.upsert('doc-1', { stableDocId: 'doc-1' } as any);
    await store.updateScripted('doc-1', 'ctx._source.x += params.delta', { delta: 1 });
    await store.delete('doc-1');
 
    for (const [args] of update.mock.calls) {
      expect(args).not.toHaveProperty('refresh');
    }
    expect(deleteDocument.mock.calls[0]?.[0]).not.toHaveProperty('refresh');
    expect(deleteByQuery).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it('requires a refreshed snapshot and complete synchronous author/publication deletion receipt', async () => {
    const refresh = vi.fn(async (_args: Record<string, unknown>) => ({ body: { _shards: { successful: 1, failed: 0 } } }));
    const deleteByQuery = vi.fn(async (_args: Record<string, unknown>) => ({
      body: { timed_out: false, version_conflicts: 0, failures: [], total: 2, deleted: 2 },
    }));
    const store = new DefaultOpenSearchClient({ indices: { refresh }, deleteByQuery });
    await store.deleteByAuthor({ canonicalId: 'actor-1' });
    await store.deleteByPublication('at://did:plc:example/site.standard.publication/one');
    expect(refresh).toHaveBeenCalledTimes(2);
    expect(deleteByQuery).toHaveBeenCalledTimes(2);
    expect(refresh.mock.invocationCallOrder[0]).toBeLessThan(deleteByQuery.mock.invocationCallOrder[0]!);
    for (const [args] of deleteByQuery.mock.calls) {
      expect(args).toMatchObject({ index: 'public-content-v1', conflicts: 'abort', wait_for_completion: true, refresh: true });
    }
    expect(deleteByQuery.mock.calls[0]?.[0]).toMatchObject({ body: { query: { bool: { should: [{ term: { 'author.canonicalId': 'actor-1' } }], minimum_should_match: 1 } } } });
    expect(JSON.stringify(deleteByQuery.mock.calls[0])).not.toContain('must_not');
    await store.deleteByAuthor({ canonicalId: 'actor-1' }, { keepSearchableByPost: true });
    expect(deleteByQuery.mock.calls[2]?.[0]).toMatchObject({ body: { query: { bool: { must_not: [{ term: { searchableByPost: true } }] } } } });
    expect(deleteByQuery.mock.calls[1]?.[0]).toMatchObject({ body: { query: { term: { publicationUri: 'at://did:plc:example/site.standard.publication/one' } } } });
  });

  it('refuses incomplete purge receipts without claiming lifecycle completion', async () => {
    const ok = { timed_out: false, version_conflicts: 0, failures: [], total: 2, deleted: 2 };
    const refresh = vi.fn().mockResolvedValue({ body: { _shards: { successful: 1, failed: 0 } } });
    const deleteByQuery = vi.fn();
    const store = new DefaultOpenSearchClient({ indices: { refresh }, deleteByQuery });
    for (const body of [undefined, {}, { ...ok, timed_out: true },
      { ...ok, version_conflicts: 1 }, { ...ok, failures: [{}] }, { ...ok, deleted: 1 },
      { ...ok, total: -1, deleted: -1 }]) {
      deleteByQuery.mockResolvedValueOnce({ body });
      await expect(store.deleteByAuthor({ canonicalId: 'actor-1' })).rejects.toThrow('lifecycle deletion incomplete');
    }
    deleteByQuery.mockClear();
    refresh.mockResolvedValueOnce({ body: { _shards: { successful: 1, failed: 1 } } });
    await expect(store.deleteByPublication('publication-1')).rejects.toThrow('pre-refresh incomplete');
    expect(deleteByQuery).not.toHaveBeenCalled();
  });

  it('does not force an OpenSearch refresh for author mutations', async () => {
    const update = vi.fn(async (_args: Record<string, unknown>) => ({ body: {} }));
    const deleteDocument = vi.fn(async (_args: Record<string, unknown>) => ({ body: {} }));
    const client = {
      update,
      delete: deleteDocument,
    };
    const store = new DefaultOpenSearchAuthorClient(client as any);

    await store.upsert('actor-1', { stableAuthorId: 'actor-1' } as any);
    await store.delete('actor-1');

    expect(update.mock.calls[0]?.[0]).not.toHaveProperty('refresh');
    expect(deleteDocument.mock.calls[0]?.[0]).not.toHaveProperty('refresh');
  });
});
