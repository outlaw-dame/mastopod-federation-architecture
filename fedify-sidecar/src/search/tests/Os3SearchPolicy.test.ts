import { describe, expect, it, vi } from 'vitest';
import {
  normalizeSearchBackendEnvironment,
  resolveSearchBackend,
} from '../../config/v6-config.js';
import { DefaultOpenSearchAuthorClient, DefaultOpenSearchClient } from '../writer/OpenSearchClient.js';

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

  it('does not force an OpenSearch refresh for normal content mutations', async () => {
    const update = vi.fn(async (_args: Record<string, unknown>) => ({ body: {} }));
    const deleteDocument = vi.fn(async (_args: Record<string, unknown>) => ({ body: {} }));
    const deleteByQuery = vi.fn(async (_args: Record<string, unknown>) => ({ body: {} }));
    const client = {
      update,
      delete: deleteDocument,
      deleteByQuery,
    };
    const store = new DefaultOpenSearchClient(client as any);

    await store.upsert('doc-1', { stableDocId: 'doc-1' } as any);
    await store.updateScripted('doc-1', 'ctx._source.x += params.delta', { delta: 1 });
    await store.delete('doc-1');
    await store.deleteByAuthor({ canonicalId: 'actor-1' });

    for (const [args] of update.mock.calls) {
      expect(args).not.toHaveProperty('refresh');
    }
    expect(deleteDocument.mock.calls[0]?.[0]).not.toHaveProperty('refresh');
    expect(deleteByQuery.mock.calls[0]?.[0]).not.toHaveProperty('refresh');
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
