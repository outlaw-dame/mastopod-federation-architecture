/**
 * Says out loud when this server's block lists or listed words are not at work.
 *
 * A list that came back empty, a setting lost in a move to another Redis, a deploy without its environment: each of
 * these lets everything through without an error anywhere. So a few minutes after the start, and every ten minutes
 * from then on, this looks a listed server and a listed word up the way a post is checked. What isn't at work is
 * logged as an error, counted (fedify_moderation_lists_in_force), and answered at
 * GET /internal/moderation/lists-in-force (sidecar token): 200 when all is at work, 503 with the problems if not.
 */
import type { FastifyInstance } from "fastify";
import type { FederationBlockService } from "../../federation-blocks/FederationBlockService.js";
import type { ContentTermScreen } from "../../content-terms/ContentTermScreen.js";
import { bearerAuthorized } from "../../discovery/routes.js";
import { moderationListsInForce } from "../../metrics/index.js";
import type { MRFAdminStore } from "../mrf/store.js";
import { listRegistrations } from "../mrf/registry/index.js";
import { MODULES_NOT_EVALUATED } from "../mrf/registry/common.js";

const FIRST_CHECK_MS = 3 * 60_000;
const CHECK_MS = 10 * 60_000;

type Log = { info(message: string, meta?: Record<string, unknown>): void; error(message: string, meta?: Record<string, unknown>): void };

export interface ListsReport {
  ok: boolean;
  problems: string[];
  serverBlocks: ReturnType<FederationBlockService["counts"]> | null;
  words: ReturnType<ContentTermScreen["inForce"]> | null;
}

export class ListsInForce {
  private timers: NodeJS.Timeout[] = [];
  private last: string | null = null;

  constructor(private readonly deps: {
    blocks: () => Pick<FederationBlockService, "problems" | "counts"> | null;
    words: () => Pick<ContentTermScreen, "problems" | "inForce"> | null;
    store: () => MRFAdminStore | null;
    logger: Log;
  }) {}

  async report(): Promise<ListsReport> {
    const blocks = this.deps.blocks();
    const words = this.deps.words();
    const [blockProblems, wordProblems] = await Promise.all([blocks?.problems() ?? [], words?.problems() ?? []]);
    moderationListsInForce.set({ list: "server-blocks" }, blockProblems.length ? 0 : 1);
    moderationListsInForce.set({ list: "words" }, wordProblems.length ? 0 : 1);
    const problems = [...blockProblems, ...wordProblems];
    return { ok: problems.length === 0, problems, serverBlocks: blocks?.counts() ?? null, words: words?.inForce() ?? null };
  }

  /** An error for as long as something is wrong; once when all is at work, with the numbers and every MRF module's mode. */
  async check(): Promise<void> {
    try {
      const { ok, problems, serverBlocks, words } = await this.report();
      const state = problems.join("; ");
      if (!ok) this.deps.logger.error(`Moderation lists are not at work: ${state}`, { problems });
      else if (this.last !== "") {
        this.deps.logger.info(`Moderation lists are at work: ${serverBlocks?.suspend ?? 0} servers blocked, ${serverBlocks?.silence ?? 0} limited, ` +
          `${words?.enforced ?? 0} words kept out, ${words?.byUse ?? 0} by use`, { modules: await this.modules() });
      }
      this.last = state;
    } catch (error) {
      this.deps.logger.error("Moderation lists could not be checked", { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async modules(): Promise<string> {
    const store = this.deps.store();
    if (!store) return "no store";
    const modes = await Promise.all(listRegistrations().map(async ({ manifest: { id } }) => {
      const stored = await store.getModuleConfig(id);
      return `${id}:${MODULES_NOT_EVALUATED.has(id) ? "not evaluated" : !stored ? "missing" : stored.enabled ? stored.mode : "off"}`;
    }));
    return modes.join(", ");
  }

  start(): void {
    this.timers = [setTimeout(() => void this.check(), FIRST_CHECK_MS), setInterval(() => void this.check(), CHECK_MS)];
    for (const timer of this.timers) timer.unref?.();
  }

  stop(): void {
    for (const timer of this.timers.splice(0)) clearInterval(timer);
  }
}

export function registerListsInForceRoute(app: FastifyInstance, deps: { sidecarToken: string; lists: ListsInForce }): void {
  app.get("/internal/moderation/lists-in-force", async (request, reply) => {
    reply.header("cache-control", "no-store");
    if (!bearerAuthorized(request, deps.sidecarToken)) return reply.code(401).send({ error: "unauthorized" });
    const report = await deps.lists.report();
    return reply.code(report.ok ? 200 : 503).send(report);
  });
}
