import { Redis } from "ioredis";
import { ulid } from "ulid";
import type { Logger } from "pino";
import { countRetiredKeywordRules, ensureDefaultModuleConfigs, readEffectiveCommunityProfile } from "./bootstrap.js";
import { resolveMrfBootstrapProfile } from "./community-safety-profile.js";
import { LoggerMRFAuditSink } from "./audit-sinks.js";
import {
  MRF_EFFECTIVE_CLIENT_IP_HEADER,
  registerMRFAdminFastifyRoutes,
} from "./fastify-routes.js";
import { runSimulationJob } from "./simulator.js";
import { InMemoryMRFAdminStore } from "./store.memory.js";
import { RedisMRFAdminStore } from "./store.redis.js";
import { forbidden } from "./errors.js";
import { withRetry } from "./utils.js";
import type { MRFAdminDeps, MRFPermission } from "./types.js";
import type { MRFAdminStore } from "./store.js";

interface RegisterOptions {
  app: any;
  logger: Logger;
  enabled: boolean;
  registerAdminRoutes?: boolean;
  bootstrapProfile?: ReturnType<typeof resolveMrfBootstrapProfile>;
  adminToken: string;
  storeMode: "memory" | "redis";
  redisUrl: string;
  redisPrefix: string;
}

function parsePermissions(req: Request): Set<string> {
  const raw = (req.headers.get("x-provider-permissions") || "").slice(0, 1024);
  const allowed = new Set<MRFPermission>(["provider:read", "provider:write", "provider:simulate"]);
  return new Set(
    raw
      .split(",")
      .map((value) => value.trim())
      .filter((value): value is MRFPermission => allowed.has(value as MRFPermission)),
  );
}

function sanitizeActor(value: string | null): string {
  const fallback = "gateway:unknown";
  if (!value) return fallback;
  const trimmed = value.trim().slice(0, 128);
  if (!/^[a-zA-Z0-9:_./@-]+$/.test(trimmed)) return fallback;
  return trimmed;
}

export async function registerMrfAdminIntegration(options: RegisterOptions): Promise<{
  redisClient: Redis | null;
  store: MRFAdminStore;
}> {
  if (!options.enabled) {
    throw new Error("MRF admin integration requested while disabled");
  }

  const registerAdminRoutes = options.registerAdminRoutes !== false;
  if (registerAdminRoutes && !options.adminToken) {
    throw new Error("ENABLE_MRF_ADMIN_API=true requires MRF_ADMIN_TOKEN");
  }

  const now = () => new Date().toISOString();
  const redisClient = options.storeMode === "redis"
    ? new Redis(options.redisUrl)
    : null;

  if (redisClient) {
    redisClient.on("error", (err: Error) => {
      options.logger.error({ error: err.message }, "MRF admin Redis client error");
    });
  }

  const store = redisClient
    ? new RedisMRFAdminStore(redisClient, { prefix: options.redisPrefix, now })
    : new InMemoryMRFAdminStore(now);

  await withRetry(
    async () => ensureDefaultModuleConfigs(store, now, options.bootstrapProfile),
    { retries: 4, baseMs: 100, maxMs: 2000 },
  );

  const effectiveCommunityProfile = await withRetry(
    () => readEffectiveCommunityProfile(store),
    { retries: 4, baseMs: 100, maxMs: 2000 },
  );
  options.logger.info({ requestedProfile: options.bootstrapProfile ?? "standard", effectiveCommunityProfile },
    "MRF persisted keyword profile verified");
  const retiredRules = await withRetry(() => countRetiredKeywordRules(store), { retries: 4, baseMs: 100, maxMs: 2000 });
  if (retiredRules > 0) {
    options.logger.warn({ retiredRules },
      "Keyword rules that match by meaning are retired and no longer match anything; replace them with exact phrases or hashtags");
  }

  if (!registerAdminRoutes) {
    options.logger.info({ storeMode: options.storeMode, profile: options.bootstrapProfile ?? "standard" },
      "MRF policy runtime initialized without admin routes");
    return { redisClient, store };
  }

  const deps = {} as MRFAdminDeps;
  Object.assign(deps, {
    adminToken: options.adminToken,
    store,
    audit: new LoggerMRFAuditSink(options.logger),
    now,
    uuid: () => ulid(),
    actorFromRequest: (req: Request) => sanitizeActor(req.headers.get("x-provider-actor")),
    // Fastify resolves this value from the direct socket plus the explicit
    // trusted-proxy policy before adapting to a Web Request. Never reconstruct
    // audit identity from caller-controlled X-Forwarded-For here.
    sourceIpFromRequest: (req: Request) =>
      req.headers.get(MRF_EFFECTIVE_CLIENT_IP_HEADER) || undefined,
    authorize: (req: Request, permission: MRFPermission) => {
      const permissions = parsePermissions(req);
      if (!permissions.has(permission)) {
        throw forbidden(`Missing required permission: ${permission}`);
      }
    },
    enqueueSimulation: async (jobId: string) => {
      setTimeout(() => {
        runSimulationJob(jobId, deps).catch((err) => {
          options.logger.error({ error: err instanceof Error ? err.message : String(err), jobId }, "MRF simulation worker error");
        });
      }, 0);
    },
  });

  registerMRFAdminFastifyRoutes(options.app, deps);

  options.logger.info(
    {
      storeMode: options.storeMode,
      redisPrefix: options.redisPrefix,
    },
    "MRF admin routes registered",
  );

  return { redisClient, store };
}
