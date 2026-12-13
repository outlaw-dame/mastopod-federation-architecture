import { X509Certificate } from 'node:crypto';

export interface OpenSearchTransportConfig {
  opensearchUrl: string;
  opensearchUsername?: string;
  opensearchPassword?: string;
  opensearchSslVerify: boolean;
  opensearchCaPem?: string;
  opensearchRequireTls?: boolean;
}

type Role = 'writer' | 'reader' | 'bootstrap';
type Env = NodeJS.ProcessEnv;

function credentials(env: Env, role: Role) {
  const prefix = role === 'writer' ? 'OPENSEARCH_' : 'OPENSEARCH_' + role.toUpperCase() + '_';
  const username = env[prefix + 'USERNAME'];
  const password = env[prefix + 'PASSWORD'];
  if (username !== undefined || password !== undefined) return {username,password};
  // Existing disposable/local installations use one credential pair. In strict
  // hosted mode separate role credentials must be explicitly configured.
  if (env['OPENSEARCH_REQUIRE_TLS'] === 'true' && role !== 'writer') {
    throw new Error('OpenSearch hosted role credentials are missing');
  }
  return {username:env['OPENSEARCH_USERNAME'],password:env['OPENSEARCH_PASSWORD']};
}

export function readOpenSearchTransportConfig(role: Role = 'writer', env: Env = process.env): OpenSearchTransportConfig {
  if (env['OPENSEARCH_REQUIRE_TLS'] !== undefined && !['true','false'].includes(env['OPENSEARCH_REQUIRE_TLS'])) {
    throw new Error('Invalid OpenSearch hosted TLS setting');
  }
  if (env['OPENSEARCH_REQUIRE_TLS'] === 'true') {
    const roles = (['writer','reader','bootstrap'] as const).map(r => credentials(env,r));
    if (roles.some(r => !r.username || !r.password) || new Set(roles.map(r=>r.username)).size !== roles.length ||
        new Set(roles.map(r=>r.password)).size !== roles.length) {
      throw new Error('OpenSearch hosted roles require distinct credentials');
    }
  }
  const {username,password} = credentials(env,role);
  return {
    opensearchUrl: env['OPENSEARCH_URL'] ?? env['OPENSEARCH_NODE'] ?? 'http://localhost:9200',
    opensearchUsername: username,
    opensearchPassword: password,
    opensearchSslVerify: env['OPENSEARCH_SSL_VERIFY'] !== 'false',
    opensearchCaPem: env['OPENSEARCH_CA_PEM'],
    opensearchRequireTls: env['OPENSEARCH_REQUIRE_TLS'] === 'true',
  };
}

/** Validate all transport settings before constructing a network client. */
export function openSearchClientOptions(config: OpenSearchTransportConfig) {
  let url: URL;
  try { url = new URL(config.opensearchUrl); }
  catch { throw new Error('Invalid OpenSearch endpoint'); }
  if (!['http:','https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Invalid OpenSearch endpoint');
  }
  const tls = url.protocol === 'https:';
  const user = config.opensearchUsername;
  const password = config.opensearchPassword;
  if (Boolean(user) !== Boolean(password)) throw new Error('Incomplete OpenSearch credentials');
  if (config.opensearchRequireTls && (!tls || !user || !password || !config.opensearchSslVerify)) {
    throw new Error('Hosted OpenSearch requires authenticated verified HTTPS');
  }
  if (config.opensearchRequireTls && user?.toLowerCase() === 'admin') {
    throw new Error('Hosted OpenSearch requires scoped service credentials');
  }
  if (tls && !config.opensearchSslVerify) throw new Error('OpenSearch TLS verification cannot be disabled');
  if (!tls && (user || config.opensearchCaPem)) throw new Error('OpenSearch credentials and trust require HTTPS');
  let ca: string[] | undefined;
  if (config.opensearchCaPem !== undefined) {
    const pem = config.opensearchCaPem.trim();
    if (pem.length > 65536) throw new Error('Invalid OpenSearch CA bundle');
    const certificates = pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
    if (!certificates?.length || certificates.length > 16 || pem.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,'').trim()) {
      throw new Error('Invalid OpenSearch CA bundle');
    }
    try {
      for (const certificate of certificates) {
        if (!new X509Certificate(certificate).ca) throw new Error('Not a CA');
      }
    } catch { throw new Error('Invalid OpenSearch CA bundle'); }
    ca = certificates;
  }
  return {
    node: url.href,
    ...(user && password ? {auth:{username:user,password}} : {}),
    ...(tls ? {ssl:{rejectUnauthorized:true,...(ca ? {ca} : {})}} : {}),
  };
}
