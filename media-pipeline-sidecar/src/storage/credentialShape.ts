import { config } from '../config/config';

/**
 * The shape of a credential, never its value: enough to tell a mistyped or
 * wrong kind of key apart (an R2 S3 access key ID is 32 hex characters and
 * its secret 64; a Cloudflare API token is neither), without logging it.
 */
export interface CredentialShape {
  length: number;
  /** Leading or trailing spaces, tabs or line breaks, which make every signature wrong. */
  paddedWithWhitespace: boolean;
  innerWhitespace: boolean;
  wrappedInQuotes: boolean;
  hex: boolean;
}

export function credentialShape(value: string): CredentialShape {
  const trimmed = value.trim();
  return {
    length: value.length,
    paddedWithWhitespace: trimmed.length !== value.length,
    innerWhitespace: /\s/.test(trimmed),
    wrappedInQuotes: /^(["']).*\1$/s.test(trimmed),
    hex: trimmed.length > 0 && /^[0-9a-f]+$/i.test(trimmed)
  };
}

function endpointHost(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return 'unparseable';
  }
}

/** What each object store is set up with, values of secrets left out. */
export function objectStoreSettingsShape(): Record<string, unknown> {
  const store = (settings: { endpoint: string; region: string; bucket: string; accessKeyId: string; secretAccessKey: string }) => ({
    endpointHost: endpointHost(settings.endpoint),
    endpointHasPath: (() => {
      try {
        return new URL(settings.endpoint).pathname.replace(/\/+$/, '') !== '';
      } catch {
        return false;
      }
    })(),
    region: settings.region,
    bucketSet: settings.bucket.length > 0,
    accessKeyId: credentialShape(settings.accessKeyId),
    secretAccessKey: credentialShape(settings.secretAccessKey)
  });
  return {
    backend: config.mediaObjectStoreBackend,
    public: store(config.s3),
    private: config.privateS3.bucket ? store(config.privateS3) : null,
    privateUsesPublicKeys:
      config.privateS3.accessKeyId === config.s3.accessKeyId && config.privateS3.secretAccessKey === config.s3.secretAccessKey
  };
}
