import crypto from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

class FallbackMoleculerError extends Error {
  constructor(message, code = 500, type = 'MoleculerError') {
    super(message);
    this.code = code;
    this.type = type;
  }
}

class FallbackUnauthorizedError extends Error {
  constructor(type, _data, message = 'Unauthorized') {
    super(message);
    this.code = 401;
    this.type = type || 'ERR_INVALID_TOKEN';
  }
}

let WebErrors = {
  ERR_INVALID_TOKEN: 'ERR_INVALID_TOKEN',
  UnAuthorizedError: FallbackUnauthorizedError,
};
let MoleculerError = FallbackMoleculerError;

try {
  const moleculerWeb = require('moleculer-web');
  if (moleculerWeb?.Errors) {
    WebErrors = moleculerWeb.Errors;
  }
} catch {
  // Optional dependency for integration tests.
}

try {
  const moleculer = require('moleculer');
  if (moleculer?.Errors?.MoleculerError) {
    MoleculerError = moleculer.Errors.MoleculerError;
  }
} catch {
  // Optional dependency for integration tests.
}

function parseBearerToken(value) {
  if (!value || typeof value !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/i.exec(value.trim());
  return match ? match[1] : null;
}

function safeTokenEquals(expected, provided) {
  if (!expected || !provided) return false;
  const left = Buffer.from(String(expected), 'utf8');
  const right = Buffer.from(String(provided), 'utf8');
  const max = Math.max(left.length, right.length);
  const leftPadded = Buffer.alloc(max, 0);
  const rightPadded = Buffer.alloc(max, 0);
  left.copy(leftPadded);
  right.copy(rightPadded);
  return left.length === right.length && crypto.timingSafeEqual(leftPadded, rightPadded);
}

function normalizePrincipal(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 4096) return null;

  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseCookieHeader(value) {
  if (!value || typeof value !== 'string' || value.length > 16384) {
    return {};
  }

  const cookies = {};
  for (const segment of value.split(';')) {
    const index = segment.indexOf('=');
    if (index <= 0) continue;
    const name = segment.slice(0, index).trim();
    const rawValue = segment.slice(index + 1).trim();
    if (!name || !rawValue) continue;
    cookies[name] = rawValue;
  }
  return cookies;
}

function normalizeResolvedPrincipal(candidate) {
  if (!candidate || typeof candidate !== 'object') {
    return null;
  }

  return normalizePrincipal(
    String(
      candidate.principal ||
      candidate.webId ||
      candidate.webid ||
      candidate.id ||
      ''
    )
  );
}

// OAUTH_SESSION_SECRET signs OAuth owner browser-session cookies (the
// backend's oauth-api signs, this service verifies). Mirrors
// pod-provider/backend/lib/oauth-session-secret.js in activity-pods: no
// fallback to ACTIVITYPODS_TOKEN or a built-in value; production needs its own
// value of at least 32 bytes; outside production an unset secret is a random
// key shared within the process.
const MIN_PRODUCTION_SESSION_SECRET_BYTES = 32;
const SESSION_SECRET_MUST_DIFFER_FROM = Object.freeze([
  'ACTIVITYPODS_TOKEN',
  'INTERNAL_API_TOKEN',
  'SIDECAR_TOKEN',
  'SIGNING_API_TOKEN',
  'ATPROTO_SYNC_SECRET_KEY',
  'SEMAPPS_COOKIE_SECRET',
  'OAUTH_REFRESH_TOKEN_ENC_KEY_HEX',
  'ATPROTO_MIGRATION_SECRET_ENC_KEY_HEX',
  'SEMAPPS_LOG_HMAC_KEY',
  'POD_MEDIA_BINDING_SECRET'
]);
// SHA-256 fingerprints of every value once published in these repositories,
// the same list as src/config/retired-internal-tokens.ts; values are not kept.
const RETIRED_SECRET_SHA256 = new Set([
  '140ed99acb64359add31a7dd01a21551f7271dec168ef8aeb3145abcd74b0b1f',
  'af4437690c2abab30fd8417be94d7fe676874fcdeddff38b2f829136116a8313',
  'bba9af837e7322ac062d8837b2880a1706c64418f66482c94698068162d6999e',
  'aa0acbed4d44e4ff9fee9b2d8a19285951bee9fb20c7a222caafb8ec2c4a63e7',
  '0cd48eed49739dfdd99efaef37d251aae5a80866e5954763c6597943fff5ce9b',
  '157ced771bacbc81552168d82355be8b1a50481d72eede6c924983c8b25e2f89',
  '757325f8edabc655641b3b45f38449804ad9f28915f0745cbec50e96bf226a70'
]);
let processSessionSecret = null;

export function resolveOauthSessionSecret({ secret, env = process.env, production } = {}) {
  const isProduction = production ?? env.NODE_ENV === 'production';
  const raw = secret === undefined ? env.OAUTH_SESSION_SECRET : secret;
  const value = typeof raw === 'string' ? raw.trim() : '';
  const warnings = [];
  if (!value) {
    if (isProduction) {
      throw new Error(
        `Set OAUTH_SESSION_SECRET to its own private random value of at least ${MIN_PRODUCTION_SESSION_SECRET_BYTES} bytes (openssl rand -hex 32).`
      );
    }
    if (!processSessionSecret) processSessionSecret = crypto.randomBytes(32).toString('hex');
    warnings.push('OAUTH_SESSION_SECRET is not set: using a random key for this process.');
    return { secret: processSessionSecret, ephemeral: true, warnings };
  }
  if (RETIRED_SECRET_SHA256.has(crypto.createHash('sha256').update(value, 'utf8').digest('hex'))) {
    throw new Error('OAUTH_SESSION_SECRET is set to a value that was published. Set a new one (openssl rand -hex 32).');
  }
  const borrowed = SESSION_SECRET_MUST_DIFFER_FROM.filter(
    name => typeof env[name] === 'string' && env[name].trim() && env[name].trim() === value
  );
  if (borrowed.length > 0) {
    const message = `OAUTH_SESSION_SECRET must have its own value; it equals ${borrowed.join(', ')}.`;
    if (isProduction) throw new Error(message);
    warnings.push(message);
  }
  if (isProduction && Buffer.byteLength(value, 'utf8') < MIN_PRODUCTION_SESSION_SECRET_BYTES) {
    throw new Error(`OAUTH_SESSION_SECRET must be at least ${MIN_PRODUCTION_SESSION_SECRET_BYTES} bytes in production.`);
  }
  return { secret: value, ephemeral: false, warnings };
}

export default {
  name: 'internal-streaming-principal-api',

  dependencies: ['api', 'auth.jwt'],

  settings: {
    // Never published to other nodes through the service registry.
    $secureSettings: ['auth.bearerToken', 'auth.oauthSessionSecret'],
    auth: {
      bearerToken: process.env.ACTIVITYPODS_TOKEN || process.env.INTERNAL_API_TOKEN || process.env.SIDECAR_TOKEN || '',
      oauthSessionCookieName: process.env.OAUTH_SESSION_COOKIE_NAME || 'oauth_session',
      // Resolved and checked in created(): see resolveOauthSessionSecret.
      oauthSessionSecret: process.env.OAUTH_SESSION_SECRET || '',
      cookieResolverAction: process.env.STREAMING_PRINCIPAL_COOKIE_RESOLVER_ACTION || '',
      tokenCookieNames: String(
        process.env.STREAMING_PRINCIPAL_TOKEN_COOKIE_NAMES || 'access_token,token,jwt,id_token'
      )
        .split(',')
        .map(value => value.trim())
        .filter(Boolean)
    },
    routePath: '/api/internal/streaming'
  },

  created() {
    const { secret, warnings } = resolveOauthSessionSecret({ secret: this.settings.auth.oauthSessionSecret });
    this.settings.auth.oauthSessionSecret = secret;
    for (const warning of warnings) this.logger?.warn(`[InternalStreamingPrincipalApi] ${warning}`);
  },

  async started() {
    const bearerToken = this.settings.auth.bearerToken;

    if (!bearerToken) {
      this.logger.warn('[InternalStreamingPrincipalApi] No internal bearer token configured; all requests will be rejected');
    }

    await this.broker.call('api.addRoute', {
      route: {
        name: 'streaming-principal-internal',
        path: this.settings.routePath,
        authorization: false,
        authentication: false,
        bodyParsers: { json: { strict: false, limit: '64kb' } },
        onBeforeCall: (_ctx, _route, req) => {
          const token = parseBearerToken(req.headers.authorization || req.headers.Authorization);
          if (!safeTokenEquals(bearerToken, token)) {
            throw new WebErrors.UnAuthorizedError(WebErrors.ERR_INVALID_TOKEN, null, 'Unauthorized');
          }
        },
        aliases: {
          'POST /resolve-principal': 'internal-streaming-principal-api.resolvePrincipal'
        }
      },
      toBottom: false
    });

    this.logger.info('[InternalStreamingPrincipalApi] Internal route registered under /api/internal/streaming/resolve-principal');
  },

  actions: {
    async resolvePrincipal(ctx) {
      this.applyResponseHeaders(ctx);

      const forwardedAuthorization = typeof ctx.params?.authorization === 'string'
        ? ctx.params.authorization.trim()
        : '';
      const forwardedCookie = typeof ctx.params?.cookie === 'string'
        ? ctx.params.cookie.trim()
        : '';

      const principal =
        await this.resolvePrincipalFromBearerToken(ctx, forwardedAuthorization) ||
        this.resolvePrincipalFromOauthSessionCookie(forwardedCookie) ||
        await this.resolvePrincipalFromCookieAction(ctx, forwardedCookie) ||
        await this.resolvePrincipalFromTokenCookie(ctx, forwardedCookie);

      if (!principal || principal === 'anon') {
        throw new MoleculerError('The forwarded auth context does not identify an authenticated principal', 401, 'LOGIN_REQUIRED');
      }

      return {
        principal,
        auth_type: forwardedAuthorization ? 'bearer' : 'cookie'
      };
    }
  },

  methods: {
    applyResponseHeaders(ctx) {
      ctx.meta.$responseHeaders = {
        ...(ctx.meta.$responseHeaders || {}),
        'Cache-Control': 'no-store',
        Pragma: 'no-cache',
        'X-Content-Type-Options': 'nosniff'
      };
    },

    async resolvePrincipalFromBearerToken(ctx, forwardedAuthorization) {
      const userToken = parseBearerToken(forwardedAuthorization);
      if (!userToken) {
        return null;
      }

      try {
        const payload = await ctx.call('auth.jwt.decodeToken', { token: userToken });
        return normalizeResolvedPrincipal(payload);
      } catch {
        throw new MoleculerError('Unable to decode forwarded bearer token', 401, 'LOGIN_REQUIRED');
      }
    },

    async resolvePrincipalFromCookieAction(ctx, forwardedCookie) {
      if (!forwardedCookie || !this.settings.auth.cookieResolverAction) {
        return null;
      }

      try {
        const resolved = await ctx.call(this.settings.auth.cookieResolverAction, {
          cookie: forwardedCookie,
          origin: typeof ctx.params?.origin === 'string' ? ctx.params.origin.trim() : undefined,
          userAgent: typeof ctx.params?.userAgent === 'string' ? ctx.params.userAgent.trim() : undefined,
          xForwardedFor: typeof ctx.params?.xForwardedFor === 'string' ? ctx.params.xForwardedFor.trim() : undefined
        });
        return normalizeResolvedPrincipal(resolved);
      } catch (error) {
        this.logger.warn('[InternalStreamingPrincipalApi] Cookie resolver action failed', {
          action: this.settings.auth.cookieResolverAction,
          error: error instanceof Error ? error.message : String(error)
        });
        return null;
      }
    },

    async resolvePrincipalFromTokenCookie(ctx, forwardedCookie) {
      if (!forwardedCookie) {
        return null;
      }

      const cookies = parseCookieHeader(forwardedCookie);
      for (const cookieName of this.settings.auth.tokenCookieNames) {
        const tokenValue = cookies[cookieName];
        if (!tokenValue) {
          continue;
        }

        const candidateToken = parseBearerToken(tokenValue) || tokenValue;
        try {
          const payload = await ctx.call('auth.jwt.decodeToken', { token: candidateToken });
          const principal = normalizeResolvedPrincipal(payload);
          if (principal) {
            return principal;
          }
        } catch {
          continue;
        }
      }

      return null;
    },

    resolvePrincipalFromOauthSessionCookie(forwardedCookie) {
      if (!forwardedCookie) {
        return null;
      }

      const sessionCookieName = this.settings.auth.oauthSessionCookieName;
      const sessionSecret = String(this.settings.auth.oauthSessionSecret || '').trim();
      if (!sessionCookieName || !sessionSecret) {
        return null;
      }

      const cookies = parseCookieHeader(forwardedCookie);
      const raw = typeof cookies[sessionCookieName] === 'string'
        ? decodeURIComponent(cookies[sessionCookieName])
        : '';
      if (!raw) {
        return null;
      }

      const [payload, sig] = raw.split('.');
      if (!payload || !sig) {
        return null;
      }

      const expected = crypto
        .createHmac('sha256', sessionSecret)
        .update(payload, 'utf8')
        .digest('base64url');
      if (!safeTokenEquals(expected, sig)) {
        return null;
      }

      let decoded;
      try {
        decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      } catch {
        return null;
      }

      const exp = Number(decoded?.exp || 0);
      if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
        return null;
      }

      return normalizePrincipal(String(decoded?.webId || ''));
    }
  }
};
