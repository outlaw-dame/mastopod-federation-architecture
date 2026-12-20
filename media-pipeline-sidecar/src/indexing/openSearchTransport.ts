import { X509Certificate } from 'node:crypto';
import { Agent, type Dispatcher } from 'undici';
import { config } from '../config/config';

/**
 * How the media indexer reaches OpenSearch: optional basic credentials and an
 * optional private CA. The rules match the sidecar's OpenSearch transport:
 * credentials and a CA only go over HTTPS, TLS is always verified, and a CA
 * bundle must hold CA certificates only.
 */
export interface OpenSearchRequestOptions {
  headers: Record<string, string>;
  dispatcher?: Dispatcher;
}

const MAX_CA_BUNDLE_BYTES = 65_536;
const MAX_CA_CERTIFICATES = 16;
const CERTIFICATE_PATTERN = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

let cached: { key: string; options: OpenSearchRequestOptions } | undefined;

export function openSearchRequestOptions(): OpenSearchRequestOptions {
  const key = JSON.stringify([
    config.opensearchUrl,
    config.opensearchUsername,
    config.opensearchPassword,
    config.opensearchCaPem
  ]);
  if (cached?.key === key) return cached.options;

  const options = buildOptions();
  const previous = cached?.options.dispatcher;
  cached = { key, options };
  if (previous) void previous.close().catch(() => undefined);
  return options;
}

function buildOptions(): OpenSearchRequestOptions {
  let url: URL;
  try {
    url = new URL(config.opensearchUrl);
  } catch {
    throw new Error('Invalid OpenSearch endpoint');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid OpenSearch endpoint');
  }

  const tls = url.protocol === 'https:';
  const username = config.opensearchUsername;
  const password = config.opensearchPassword;
  const caPem = config.opensearchCaPem;
  if (Boolean(username) !== Boolean(password)) throw new Error('Incomplete OpenSearch credentials');
  if (!tls && (username || caPem)) throw new Error('OpenSearch credentials and trust require HTTPS');

  const headers: Record<string, string> = {};
  if (username && password) {
    headers.authorization = `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
  }

  if (!tls) return { headers };
  const ca = caPem ? parseCaBundle(caPem) : undefined;
  return {
    headers,
    dispatcher: new Agent({ connect: { rejectUnauthorized: true, ...(ca ? { ca } : {}) } })
  };
}

function parseCaBundle(value: string): string[] {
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
