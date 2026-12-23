import { X509Certificate, createHash } from 'node:crypto';
import { Agent, fetch } from 'undici';
import { config } from '../config/config';
import { CanonicalAsset } from '../contracts/CanonicalAsset';
import { SafetySignal } from '../adapters/safetySignals';
import { NonRetryableMediaPipelineError, RetryableMediaPipelineError, isLikelyTransientError } from '../utils/errorHandling';
import { retryAsync } from '../utils/retry';

export interface MediaAssetIndexRequest {
  asset: CanonicalAsset;
  signals: SafetySignal[];
  /**
   * When the labels were computed (Redis server clock, microseconds). The
   * index keeps the newest write per asset (external versioning), so an older
   * write that arrives late is refused rather than overwriting newer labels.
   */
  version?: number;
}

/** OpenSearch's answer to a write older than the stored document. */
const SUPERSEDED_STATUS = 409;

/**
 * Field types for media-assets, applied by an index template when OpenSearch
 * creates the index on the first write. Without it every string became
 * `text` plus a `.keyword` copy; exact types made the index 15.5% smaller
 * (measured, 60k assets, LZ4). Fields not listed still map dynamically, so a
 * field added to the document later is never refused.
 */
export const MEDIA_ASSETS_INDEX_TEMPLATE = {
  index_patterns: ['media-assets'],
  priority: 100,
  template: {
    // Zstandard level 1, as for the sidecar's fresh search indexes
    // (docs/opensearch-codec-cost-qualification.md). Applies when the index is
    // created; an existing index keeps its codec.
    settings: { index: { codec: 'zstd', 'codec.compression_level': 1 } },
    mappings: {
      properties: {
        assetId: { type: 'keyword' },
        mimeType: { type: 'keyword' },
        width: { type: 'integer' },
        height: { type: 'integer' },
        createdAt: { type: 'date' },
        lastSeenAt: { type: 'date' },
        ingestCount: { type: 'integer' },
        playbackVariantCount: { type: 'short' },
        playbackVariantWidths: { type: 'integer' },
        streamingManifestCount: { type: 'short' },
        streamingProtocols: { type: 'keyword' },
        streamingVariantCount: { type: 'short' },
        labels: { type: 'keyword' }
      }
    }
  }
} as const;

const templateReady = new Set<string>();

interface OpenSearchAccess {
  headers: Record<string, string>;
  dispatcher?: Agent;
}
let access: { key: string; value: OpenSearchAccess } | null = null;

const MAX_CA_BUNDLE_BYTES = 65_536;
const MAX_CA_CERTIFICATES = 16;
const CERTIFICATE_PATTERN = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

/** The OpenSearch base URL: http or https, with no login, query or fragment in it. */
function checkedEndpoint(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('Invalid OpenSearch endpoint');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid OpenSearch endpoint');
  }
  return url;
}

/** A private CA bundle: PEM certificate-authority certificates only, within size and count limits. */
function checkedCaBundle(value: string): string[] {
  const pem = value.trim();
  const certificates = pem.match(CERTIFICATE_PATTERN);
  if (
    pem.length > MAX_CA_BUNDLE_BYTES ||
    !certificates?.length ||
    certificates.length > MAX_CA_CERTIFICATES ||
    pem.replace(CERTIFICATE_PATTERN, '').trim()
  ) {
    throw new Error('Invalid OpenSearch CA bundle');
  }
  try {
    for (const certificate of certificates) {
      if (!new X509Certificate(certificate).ca) throw new Error('Not a CA');
    }
  } catch {
    throw new Error('Invalid OpenSearch CA bundle');
  }
  return certificates;
}

/**
 * Credentials and trust for the hosted node. A login or a private CA is only
 * sent over HTTPS, and TLS verification is never turned off. The endpoint may
 * not carry a login or query, and a private CA bundle may hold CA certificates
 * only. When the settings change, the previous connection pool is closed.
 */
export function openSearchAccess(settings: {
  url: string;
  username?: string;
  password?: string;
  caPem?: string;
} = { url: config.opensearchUrl, username: config.opensearchUsername, password: config.opensearchPassword, caPem: config.opensearchCaPem }): OpenSearchAccess {
  // A digest, so a rotated password builds a new header without keeping the old one in the key.
  const passwordId = settings.password ? createHash('sha256').update(settings.password).digest('hex') : '';
  const key = JSON.stringify([settings.url, settings.username, passwordId, settings.caPem]);
  if (access?.key === key) return access.value;
  const https = checkedEndpoint(settings.url).protocol === 'https:';
  if (Boolean(settings.username) !== Boolean(settings.password)) throw new Error('Incomplete OpenSearch credentials');
  if (!https && (settings.username || settings.caPem)) throw new Error('OpenSearch credentials and trust require HTTPS');
  const ca = settings.caPem ? checkedCaBundle(settings.caPem) : undefined;
  const headers: Record<string, string> = {};
  if (settings.username && settings.password) {
    headers.authorization = `Basic ${Buffer.from(`${settings.username}:${settings.password}`).toString('base64')}`;
  }
  const value: OpenSearchAccess = {
    headers,
    ...(ca ? { dispatcher: new Agent({ connect: { ca, rejectUnauthorized: true } }) } : {})
  };
  const previous = access?.value.dispatcher;
  access = { key, value };
  if (previous) void previous.close().catch(() => undefined);
  return value;
}

/**
 * Puts the media-assets index template once per OpenSearch URL. A failure
 * never blocks indexing (the index then maps dynamically, as before) and is
 * tried again on the next write. A template applies only when the index is
 * created, so an existing index keeps its mapping.
 */
async function ensureMediaAssetsTemplate(): Promise<void> {
  const url = config.opensearchUrl;
  if (templateReady.has(url)) return;
  try {
    const { headers, dispatcher } = openSearchAccess();
    const res = await fetch(`${url}/_index_template/media-assets`, {
      method: 'PUT',
      headers: { ...headers, 'content-type': 'application/json' },
      dispatcher,
      body: JSON.stringify(MEDIA_ASSETS_INDEX_TEMPLATE),
      signal: AbortSignal.timeout(config.requestTimeoutMs)
    });
    await res.arrayBuffer().catch(() => undefined);
    if (res.ok) templateReady.add(url);
  } catch {
    // OpenSearch unreachable: the bulk write below reports it.
  }
}

function buildIndexDocument(asset: CanonicalAsset, signals: SafetySignal[]): Record<string, unknown> {
  return {
    assetId: asset.assetId,
    mimeType: asset.mimeType,
    width: asset.width,
    height: asset.height,
    createdAt: asset.createdAt,
    lastSeenAt: asset.lastSeenAt || asset.createdAt,
    ingestCount: asset.ingestCount ?? 1,
    playbackVariantCount: asset.variants.playback?.length || 0,
    playbackVariantWidths: asset.variants.playback?.flatMap((variant) => typeof variant.width === 'number' ? [variant.width] : []) || [],
    streamingManifestCount: asset.variants.streaming?.length || 0,
    streamingProtocols: asset.variants.streaming?.map((manifest) => manifest.protocol) || [],
    streamingVariantCount: asset.variants.streaming?.reduce((count, manifest) => count + manifest.variants.length, 0) || 0,
    labels: [...new Set(signals.flatMap((signal) => signal.labels))]
  };
}

export async function indexMediaAsset(asset: CanonicalAsset, signals: SafetySignal[]): Promise<void> {
  await indexMediaAssets([{ asset, signals }]);
}

export async function indexMediaAssets(items: MediaAssetIndexRequest[]): Promise<void> {
  if (items.length === 0) {
    return;
  }

  const payload = items
    .map(({ asset, signals, version }) => [
      JSON.stringify({
        index: {
          _index: 'media-assets',
          _id: asset.assetId,
          ...(typeof version === 'number' && Number.isSafeInteger(version) && version >= 0
            ? { version, version_type: 'external_gte' }
            : {})
        }
      }),
      JSON.stringify(buildIndexDocument(asset, signals))
    ].join('\n'))
    .join('\n') + '\n';

  await ensureMediaAssetsTemplate();
  await retryAsync(async () => {
    const { headers, dispatcher } = openSearchAccess();
    const res = await fetch(`${config.opensearchUrl}/_bulk`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/x-ndjson' },
      dispatcher,
      body: payload,
      signal: AbortSignal.timeout(config.requestTimeoutMs)
    });

    if (res.status >= 500 || res.status === 429) {
      throw new RetryableMediaPipelineError({
        code: 'OPENSEARCH_TRANSIENT_FAILURE',
        message: `Transient OpenSearch indexing failure: ${res.status}`,
        statusCode: res.status
      });
    }
    if (!res.ok) {
      throw new NonRetryableMediaPipelineError({
        code: 'OPENSEARCH_INDEX_REJECTED',
        message: `OpenSearch indexing failed: ${await res.text()}`,
        statusCode: res.status
      });
    }

    const json = await res.json() as {
      errors?: boolean;
      items?: Array<{ index?: { _id?: string; status?: number; error?: { reason?: string } } }>;
    };
    if (json.errors) {
      const failures = (json.items || [])
        .flatMap((item) => {
          const indexError = item.index;
          // A newer write for this asset is already indexed: nothing to do.
          if (!indexError?.error || indexError.status === SUPERSEDED_STATUS) {
            return [];
          }

          return [{
            id: indexError._id || 'unknown',
            status: indexError.status || 0,
            reason: indexError.error.reason || 'unknown'
          }];
        });

      if (failures.length === 0) return;
      throw new NonRetryableMediaPipelineError({
        code: 'OPENSEARCH_BULK_PARTIAL_FAILURE',
        message: `OpenSearch bulk indexing failed for ${failures.length} document(s): ${failures.map((failure) => `${failure.id}:${failure.status}`).join(', ')}`
      });
    }
  }, {
    retries: 3,
    baseDelayMs: 400,
    maxDelayMs: 4000,
    shouldRetry: isLikelyTransientError
  });
}
