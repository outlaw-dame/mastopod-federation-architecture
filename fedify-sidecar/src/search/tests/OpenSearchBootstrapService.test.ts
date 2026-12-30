/**
 * OpenSearchBootstrapService — OS3 unit tests.
 */

import { describe, expect, it, vi } from 'vitest';
import { OpenSearchBootstrapService } from '../service/OpenSearchBootstrapService.js';
import { logger } from '../../utils/logger.js';

type StubCallRecord = { method: string; args: unknown[] };

function buildHealthyClusterStub(calls: StubCallRecord[]) {
  return {
    cluster: {
      health: vi.fn(async () => {
        calls.push({ method: 'cluster.health', args: [] });
        return { body: { status: 'yellow' } };
      }),
    },
    indices: {
      exists: vi.fn(async () => {
        calls.push({ method: 'indices.exists', args: [] });
        return { body: false };
      }),
      create: vi.fn(async ({ index, body }: { index: string; body: any }) => {
        calls.push({ method: 'indices.create', args: [index, body] });
        return { body: { acknowledged: true } };
      }),
      putMapping: vi.fn(async () => ({ body: { acknowledged: true } })),
      putSettings: vi.fn(async () => ({ body: { acknowledged: true } })),
    },
    close: vi.fn(async () => {}),
  };
}

function buildAlreadyExistsStub(calls: StubCallRecord[]) {
  return {
    cluster: {
      health: vi.fn(async () => ({ body: { status: 'green' } })),
    },
    indices: {
      exists: vi.fn(async () => ({ body: true })),
      create: vi.fn(async () => {
        calls.push({ method: 'indices.create', args: ['SHOULD_NOT_CREATE'] });
        return { body: { acknowledged: true } };
      }),
      putMapping: vi.fn(async () => {
        calls.push({ method: 'indices.putMapping', args: [] });
        return { body: { acknowledged: true } };
      }),
      putSettings: vi.fn(async (args: Record<string, unknown>) => {
        calls.push({ method: 'indices.putSettings', args: [args] });
        return { body: { acknowledged: true } };
      }),
    },
    close: vi.fn(async () => {}),
  };
}

const FAST_CONFIG = {
  opensearchUrl: 'http://localhost:9200',
  opensearchSslVerify: false,
  maxRetries: 3,
  baseRetryDelayMs: 10,
  maxRetryDelayMs: 50,
  bootstrapTimeoutMs: 10_000,
};

describe('OpenSearchBootstrapService', () => {
  it('creates only public content and author indices on a fresh cluster', async () => {
    const calls: StubCallRecord[] = [];
    const stub = buildHealthyClusterStub(calls);
    const service = new OpenSearchBootstrapService(FAST_CONFIG);
    (service as any).client = stub;

    await service.bootstrap();

    expect(stub.indices.create).toHaveBeenCalledTimes(2);
    expect(stub.indices.putSettings).not.toHaveBeenCalled();
    const creates = calls.filter((call) => call.method === 'indices.create');
    const createdIndices = creates.map((call) => call.args[0]);
    expect(createdIndices).toEqual(expect.arrayContaining(['public-content-v1', 'public-author-v1']));

    const contentCreate = creates.find((call) => call.args[0] === 'public-content-v1');
    const contentBody = contentCreate?.args[1] as any;
    expect(contentBody.settings?.index?.knn).toBeUndefined();
    expect(contentBody.settings?.index?.default_pipeline).toBeUndefined();
    expect(contentBody.mappings?.properties?.embedding).toBeUndefined();
    expect(contentBody.mappings?.properties?.embeddingStatus).toBeUndefined();
    expect(contentBody.mappings?.properties?.embeddingUpdatedAt).toBeUndefined();
  });

  it('creates fresh content and author indices with explicitly selected Zstd level 1', async () => {
    const calls: StubCallRecord[] = [];
    const stub = buildHealthyClusterStub(calls);
    const service = new OpenSearchBootstrapService({ ...FAST_CONFIG, freshIndexCodec: 'zstd' });
    (service as any).client = stub;
    await service.bootstrap();
    expect(stub.indices.create).toHaveBeenCalledTimes(2);
    for (const call of calls.filter(call => call.method === 'indices.create')) {
      expect(call.args[1]).toMatchObject({ settings: { index: { codec: 'zstd', 'codec.compression_level': 1 } } });
    }
    expect(stub.indices.putSettings).not.toHaveBeenCalled();
  });

  it('creates fresh indices with Zstd level 1 when no codec is chosen, and LZ4 only when asked', async () => {
    const zstdStub = buildHealthyClusterStub([]);
    const byDefault = new OpenSearchBootstrapService({ ...FAST_CONFIG });
    (byDefault as any).client = zstdStub;
    await byDefault.bootstrap();
    expect(zstdStub.indices.create).toHaveBeenCalledTimes(2);
    for (const call of zstdStub.indices.create.mock.calls) {
      expect(call[0].body).toMatchObject({ settings: { index: { codec: 'zstd', 'codec.compression_level': 1 } } });
    }

    const lz4Calls: StubCallRecord[] = [];
    const lz4Stub = buildHealthyClusterStub(lz4Calls);
    const lz4 = new OpenSearchBootstrapService({ ...FAST_CONFIG, freshIndexCodec: 'default' });
    (lz4 as any).client = lz4Stub;
    await lz4.bootstrap();
    expect(lz4Stub.indices.create).toHaveBeenCalledTimes(2);
    for (const call of lz4Calls.filter(call => call.method === 'indices.create')) {
      expect((call.args[1] as any).settings?.index?.codec).toBeUndefined();
    }
  });

  it('does not change existing index codecs even when fresh Zstd is selected', async () => {
    const stub = buildAlreadyExistsStub([]);
    const service = new OpenSearchBootstrapService({ ...FAST_CONFIG, freshIndexCodec: 'zstd' });
    (service as any).client = stub;
    await service.bootstrap();
    expect(stub.indices.create).not.toHaveBeenCalled();
    expect(stub.indices.putSettings).toHaveBeenCalledTimes(1);
    expect(stub.indices.putSettings).toHaveBeenCalledWith({
      index: 'public-content-v1', body: { index: { default_pipeline: '_none' } },
    });
  });

  it('checks cluster health before writes', async () => {
    const calls: StubCallRecord[] = [];
    const stub = buildHealthyClusterStub(calls);
    const service = new OpenSearchBootstrapService(FAST_CONFIG);
    (service as any).client = stub;

    await service.bootstrap();

    expect(stub.cluster.health).toHaveBeenCalledOnce();
    expect(calls[0]?.method).toBe('cluster.health');
  });

  it('clears the legacy content default pipeline and applies additive mappings on existing indices', async () => {
    const calls: StubCallRecord[] = [];
    const stub = buildAlreadyExistsStub(calls);
    const service = new OpenSearchBootstrapService(FAST_CONFIG);
    (service as any).client = stub;

    await service.bootstrap();

    expect(stub.indices.create).not.toHaveBeenCalled();
    expect(stub.indices.putMapping).toHaveBeenCalledTimes(2);
    expect(stub.indices.putSettings).toHaveBeenCalledTimes(1);
    expect(stub.indices.putSettings).toHaveBeenCalledWith({
      index: 'public-content-v1',
      body: { index: { default_pipeline: '_none' } },
    });
  });

  it('retries unhealthy cluster probes until healthy', async () => {
    let probeCount = 0;
    const stub = {
      cluster: {
        health: vi.fn(async () => {
          probeCount += 1;
          return { body: { status: probeCount < 3 ? 'red' : 'yellow' } };
        }),
      },
      indices: {
        exists: vi.fn(async () => ({ body: false })),
        create: vi.fn(async () => ({ body: { acknowledged: true } })),
        putMapping: vi.fn(async () => ({ body: { acknowledged: true } })),
        putSettings: vi.fn(async () => ({ body: { acknowledged: true } })),
      },
      close: vi.fn(async () => {}),
    };
    const service = new OpenSearchBootstrapService(FAST_CONFIG);
    (service as any).client = stub;

    await service.bootstrap();

    expect(probeCount).toBe(3);
  });

  it('throws when cluster health exhausts retries', async () => {
    const service = new OpenSearchBootstrapService({
      ...FAST_CONFIG,
      maxRetries: 2,
      baseRetryDelayMs: 1,
      maxRetryDelayMs: 5,
    });
    (service as any).client = {
      cluster: { health: vi.fn(async () => { throw new Error('connection refused'); }) },
      close: vi.fn(async () => {}),
    };

    await expect(service.bootstrap()).rejects.toThrow(/not reachable after/);
  });

  it('reports rejected cluster health status without logging response details or performing writes', async () => {
    const warn = vi.spyOn(logger, 'warn');
    try {
      const stub = buildHealthyClusterStub([]);
      stub.cluster.health.mockRejectedValueOnce(Object.assign(new Error('secret response reason'), {
        name: 'ResponseError',
        meta: { statusCode: 408, body: { status: 'red', error: { reason: 'secret response reason' } }, headers: { authorization: 'secret token' } },
      }));
      const service = new OpenSearchBootstrapService({ ...FAST_CONFIG, maxRetries: 1 });
      (service as any).client = stub;

      await expect(service.bootstrap()).rejects.toThrow(/not reachable after/);
      expect(stub.indices.create).not.toHaveBeenCalled();
      expect(stub.indices.exists).not.toHaveBeenCalled();
      const failure = warn.mock.calls.filter(([message]) => message === '[OpenSearchBootstrap] Cluster health check failed');
      expect(failure).toHaveLength(1);
      expect(failure[0]?.[1]).toMatchObject({ httpStatus: 408, clusterStatus: 'red', error: 'ResponseError' });
      expect(JSON.stringify(failure)).not.toContain('secret');
    } finally {
      warn.mockRestore();
    }
  });

  it('fails startup when a required mapping update is rejected', async () => {
    const service = new OpenSearchBootstrapService(FAST_CONFIG);
    (service as any).client = {
      cluster: { health: vi.fn(async () => ({ body: { status: 'yellow' } })) },
      indices: {
        exists: vi.fn(async () => ({ body: true })),
        create: vi.fn(async () => ({ body: { acknowledged: true } })),
        putSettings: vi.fn(async () => ({ body: { acknowledged: true } })),
        putMapping: vi.fn(async () => {
          throw new Error('mapper [text] cannot be changed');
        }),
      },
      close: vi.fn(async () => {}),
    };

    await expect(service.bootstrap()).rejects.toThrow(/mapper \[text\] cannot be changed/);
  });

  it('fails closed if the legacy content default pipeline cannot be disabled', async () => {
    const service = new OpenSearchBootstrapService({
      ...FAST_CONFIG,
      maxRetries: 1,
    });
    (service as any).client = {
      cluster: { health: vi.fn(async () => ({ body: { status: 'yellow' } })) },
      indices: {
        exists: vi.fn(async () => ({ body: true })),
        putSettings: vi.fn(async () => {
          throw new Error('put settings rejected');
        }),
        putMapping: vi.fn(async () => ({ body: { acknowledged: true } })),
      },
      close: vi.fn(async () => {}),
    };

    await expect(service.bootstrap()).rejects.toThrow(/put settings rejected/);
  });

  it('requires acknowledged creation, pipeline configuration and mappings', async () => {
    for (const method of ['create', 'putSettings', 'putMapping'] as const) {
      const service = new OpenSearchBootstrapService({ ...FAST_CONFIG, maxRetries: 1 });
      const stub = method === 'create' ? buildHealthyClusterStub([]) : buildAlreadyExistsStub([]);
      stub.indices[method].mockResolvedValueOnce({ body: { acknowledged: false } } as any);
      (service as any).client = stub;
      await expect(service.bootstrap()).rejects.toThrow(/not acknowledged/);
    }
  });

  it('enforces the bootstrap deadline', async () => {
    const service = new OpenSearchBootstrapService({
      ...FAST_CONFIG,
      maxRetries: 5,
      baseRetryDelayMs: 1,
      maxRetryDelayMs: 5,
      bootstrapTimeoutMs: 50,
    });
    (service as any).client = {
      cluster: {
        health: vi.fn(
          () => new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 200)),
        ),
      },
      close: vi.fn(async () => {}),
    };

    await expect(service.bootstrap()).rejects.toThrow(/[Dd]eadline|not reachable after/);
  });

  it('says which existing indexes are not on Zstd yet, and not those that are', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const info = vi.spyOn(logger, 'info');
    try {
      const stub: any = buildAlreadyExistsStub([]);
      stub.indices.getSettings = vi.fn(async ({ index }: { index: string }) => ({
        body: { [index]: { settings: index === 'public-content-v1' ? { 'index.codec': 'zstd', 'index.codec.compression_level': '1' } : {} } },
      }));
      const service = new OpenSearchBootstrapService({ ...FAST_CONFIG });
      (service as any).client = stub;
      await service.bootstrap();
      const codecs = info.mock.calls.filter(([msg]) => msg === '[OpenSearchBootstrap] Index codec').map(([, meta]) => meta);
      expect(codecs).toEqual(expect.arrayContaining([
        expect.objectContaining({ index: 'public-content-v1', codec: 'zstd' }),
        expect.objectContaining({ index: 'public-author-v1', codec: 'default' }),
      ]));
      const rebuild = warn.mock.calls.filter(([msg]) => String(msg).includes('keeps its codec until it is rebuilt'));
      expect(rebuild.map(([, meta]) => (meta as any).index)).toEqual(['public-author-v1']);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });
});
