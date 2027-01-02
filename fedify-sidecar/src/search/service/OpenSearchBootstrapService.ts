/**
 * OpenSearchBootstrapService
 *
 * OS3 canonical bootstrap for the rebuildable Tier-3 public query projection.
 * Current runtime requirements are lexical/faceted only, so bootstrap creates
 * only the public content and author indices. Historical embedding ingest and
 * hybrid-search pipelines are intentionally not created.
 */

import { Client as OpenSearchNativeClient } from '@opensearch-project/opensearch';
import { PublicContentMapping } from '../mappings/PublicContentMapping.js';
import { PublicAuthorMapping } from '../mappings/PublicAuthorMapping.js';
import { openSearchClientOptions, readOpenSearchTransportConfig, type OpenSearchTransportConfig } from './OpenSearchTransport.js';
import { logger } from '../../utils/logger.js';

export interface OpenSearchBootstrapConfig extends OpenSearchTransportConfig {
  maxRetries: number;
  baseRetryDelayMs: number;
  maxRetryDelayMs: number;
  bootstrapTimeoutMs: number;
  /** Codec for a freshly created index (Zstd level 1 unless 'default'); never changes an existing index. */
  freshIndexCodec?: 'default' | 'zstd';
}

type CanonicalIndexMapping = typeof PublicContentMapping | typeof PublicAuthorMapping;

const CONTENT_INDEX = 'public-content-v1';
const AUTHOR_INDEX = 'public-author-v1';

/** Retain diagnostic status without logging request metadata, response reasons or credentials. */
function safeBootstrapFailure(error: unknown): Record<string, unknown> {
  const meta = typeof error === 'object' && error !== null && 'meta' in error
    ? error.meta : undefined;
  const statusCode = typeof meta === 'object' && meta !== null && 'statusCode' in meta
    ? meta.statusCode : undefined;
  const body = typeof meta === 'object' && meta !== null && 'body' in meta
    ? meta.body : undefined;
  const clusterStatus = typeof body === 'object' && body !== null && 'status' in body
    ? body.status : undefined;
  return {
    error: error instanceof Error && ['ResponseError', 'ConnectionError', 'TimeoutError', 'NoLivingConnectionsError'].includes(error.name)
      ? error.name : 'OpenSearch request failed',
    ...(typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 100 && statusCode <= 599
      ? { httpStatus: statusCode } : {}),
    ...(clusterStatus === 'red' || clusterStatus === 'yellow' || clusterStatus === 'green'
      ? { clusterStatus } : {}),
  };
}

export class OpenSearchBootstrapService {
  private client: OpenSearchNativeClient;

  constructor(private readonly config: OpenSearchBootstrapConfig) {
    this.client = new OpenSearchNativeClient({
      ...openSearchClientOptions(config), requestTimeout: 30_000, maxRetries: 0,
    });
  }

  async bootstrap(): Promise<void> {
    const deadline = Date.now() + this.config.bootstrapTimeoutMs;

    logger.info('[OpenSearchBootstrap] Starting lexical/faceted bootstrap', {
      maxRetries: this.config.maxRetries,
      bootstrapTimeoutMs: this.config.bootstrapTimeoutMs,
    });

    await this.waitForCluster(deadline);
    await this.ensureIndex(CONTENT_INDEX, PublicContentMapping, deadline);
    await this.ensureIndex(AUTHOR_INDEX, PublicAuthorMapping, deadline);

    logger.info('[OpenSearchBootstrap] Bootstrap complete', {
      vectorSearchEnabled: false,
      hybridPipelineEnabled: false,
    });
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private async waitForCluster(deadline: number): Promise<void> {
    let attempt = 0;

    while (attempt < this.config.maxRetries) {
      this.assertDeadline(deadline, 'waitForCluster');

      try {
        const response = await this.client.cluster.health({
          wait_for_status: 'yellow',
          timeout: '10s',
        });
        const status = response.body?.['status'];
        if (status === 'yellow' || status === 'green') {
          logger.info('[OpenSearchBootstrap] Cluster healthy', { status });
          return;
        }
        logger.warn('[OpenSearchBootstrap] Cluster status not ready', { status: status === 'red' ? status : 'unknown' });
      } catch (error: unknown) {
        logger.warn('[OpenSearchBootstrap] Cluster health check failed', {
          attempt: attempt + 1,
          maxRetries: this.config.maxRetries,
          ...safeBootstrapFailure(error),
        });
      }

      attempt += 1;
      if (attempt < this.config.maxRetries) {
        await this.backoff(attempt, deadline);
      }
    }

    throw new Error(
      `[OpenSearchBootstrap] Cluster not reachable after ${this.config.maxRetries} attempts`,
    );
  }

  private async ensureIndex(
    indexName: string,
    mapping: CanonicalIndexMapping,
    deadline: number,
  ): Promise<void> {
    await this.retryableOperation(`ensureIndex(${indexName})`, deadline, async () => {
      const exists = await this.client.indices.exists({ index: indexName });
      if (exists.body === true) {
        logger.info('[OpenSearchBootstrap] Index already exists', { index: indexName });
        if (indexName === CONTENT_INDEX) {
          await this.clearLegacyDefaultPipeline(indexName);
        }
        await this.updateRequiredMappings(indexName, mapping.mappings);
        return;
      }

      const created = await this.client.indices.create({
        index: indexName,
        body: {
          settings: this.config.freshIndexCodec !== 'default'
            ? { ...mapping.settings, index: { ...mapping.settings.index, codec: 'zstd', 'codec.compression_level': 1 } }
            : mapping.settings,
          mappings: mapping.mappings,
        },
      });
      if (created.body?.['acknowledged'] !== true) {
        throw new Error('[OpenSearchBootstrap] Index creation not acknowledged');
      }
      logger.info('[OpenSearchBootstrap] Index created', { index: indexName });
    });
    await this.reportCodec(indexName);
  }

  /**
   * Logs the index's stored codec. A codec applies only when an index is
   * created, so an index made before Zstd keeps LZ4 until it is rebuilt; this
   * says so instead of leaving it to be guessed. Informational only.
   */
  private async reportCodec(indexName: string): Promise<void> {
    try {
      const response = await (this.client.indices as any).getSettings({ index: indexName, name: 'index.codec*', flat_settings: true });
      const settings = response?.body?.[indexName]?.settings ?? {};
      const codec = String(settings['index.codec'] ?? 'default');
      logger.info('[OpenSearchBootstrap] Index codec', {
        index: indexName,
        codec,
        compressionLevel: settings['index.codec.compression_level'] ?? null,
      });
      if (this.config.freshIndexCodec !== 'default' && codec !== 'zstd') {
        logger.warn('[OpenSearchBootstrap] Index was made before Zstd and keeps its codec until it is rebuilt', { index: indexName, codec });
      }
    } catch (error) {
      logger.warn('[OpenSearchBootstrap] Could not read the index codec', {
        index: indexName,
        ...safeBootstrapFailure(error),
      });
    }
  }

  /**
   * Older public-content-v1 indices may still point at the Phase 5.5 embedding
   * ingest pipeline. OpenSearch uses `_none` to explicitly disable a default
   * pipeline. Clearing it is required before operators can safely remove the
   * obsolete pipeline and prevents legacy embedding-status mutation on new
   * lexical-only documents.
   */
  private async clearLegacyDefaultPipeline(indexName: string): Promise<void> {
    const updated = await this.client.indices.putSettings({
      index: indexName,
      body: {
        index: {
          default_pipeline: '_none',
        },
      },
    });
    if (updated.body?.['acknowledged'] !== true) {
      throw new Error('[OpenSearchBootstrap] Pipeline setting not acknowledged');
    }
    logger.info('[OpenSearchBootstrap] Cleared legacy default ingest pipeline', {
      index: indexName,
    });
  }

  private async updateRequiredMappings(
    indexName: string,
    mappings: CanonicalIndexMapping['mappings'],
  ): Promise<void> {
    // A rejected required mapping is not a compatible query projection.
    // Let the bounded bootstrap retry/deadline handling report failure.
    const properties = mappings.properties;
    if (!properties) throw new Error('[OpenSearchBootstrap] Required mapping missing');
    const updated = await this.client.indices.putMapping({
      index: indexName,
      body: { properties },
    });
    if (updated.body?.['acknowledged'] !== true) {
      throw new Error('[OpenSearchBootstrap] Required mapping not acknowledged');
    }
    logger.debug('[OpenSearchBootstrap] Required mappings updated', { indexName });
  }

  private async retryableOperation(
    operationName: string,
    deadline: number,
    operation: () => Promise<void>,
  ): Promise<void> {
    let attempt = 0;

    while (attempt < this.config.maxRetries) {
      this.assertDeadline(deadline, operationName);
      try {
        await operation();
        return;
      } catch (error: unknown) {
        attempt += 1;
        if (attempt >= this.config.maxRetries) {
          logger.error(`[OpenSearchBootstrap] ${operationName} failed after max retries`, {
            attempts: attempt,
            ...safeBootstrapFailure(error),
          });
          throw error;
        }
        await this.backoff(attempt, deadline);
      }
    }
  }

  private async backoff(attempt: number, deadline: number): Promise<void> {
    this.assertDeadline(deadline, 'backoff');
    const exponential = Math.min(
      this.config.baseRetryDelayMs * 2 ** Math.max(0, attempt - 1),
      this.config.maxRetryDelayMs,
    );
    const jitter = Math.floor(Math.random() * Math.max(1, Math.floor(exponential * 0.2)));
    const delay = Math.min(exponential + jitter, Math.max(0, deadline - Date.now()));
    if (delay <= 0) {
      this.assertDeadline(deadline, 'backoff');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, delay));
  }

  private assertDeadline(deadline: number, operationName: string): void {
    if (Date.now() >= deadline) {
      throw new Error(`[OpenSearchBootstrap] Bootstrap deadline exceeded during ${operationName}`);
    }
  }
}

export function createOpenSearchBootstrapConfig(): OpenSearchBootstrapConfig {
  // Zstd level 1: about a quarter smaller than LZ4 for posts and a third for
  // authors on 3.10.1 (docs/opensearch-codec-cost-qualification.md).
  // OPENSEARCH_FRESH_INDEX_CODEC=default keeps LZ4.
  const codec = process.env['OPENSEARCH_FRESH_INDEX_CODEC'] ?? 'zstd';
  if (codec !== 'default' && codec !== 'zstd') throw new Error('Invalid OPENSEARCH_FRESH_INDEX_CODEC');
  return {
    freshIndexCodec: codec,
    ...readOpenSearchTransportConfig('bootstrap'),
    maxRetries: Number.parseInt(process.env['OPENSEARCH_BOOTSTRAP_MAX_RETRIES'] ?? '8', 10),
    baseRetryDelayMs: Number.parseInt(process.env['OPENSEARCH_BOOTSTRAP_RETRY_BASE_MS'] ?? '500', 10),
    maxRetryDelayMs: Number.parseInt(process.env['OPENSEARCH_BOOTSTRAP_RETRY_MAX_MS'] ?? '8000', 10),
    bootstrapTimeoutMs: Number.parseInt(process.env['OPENSEARCH_BOOTSTRAP_TIMEOUT_MS'] ?? '120000', 10),
  };
}
