/**
 * One-off check of friend suggestions with real public accounts: popular fediverse accounts from FediDB and the
 * accounts Bluesky Directory features. Reads public data only and follows nobody.
 */
import { AccountConsentChecker } from "../../src/discovery/AccountConsent.js";
import { appViewGetter, getJson } from "../../src/discovery/createDiscovery.js";
import { FollowLists } from "../../src/discovery/FollowLists.js";
import { PopularAccounts } from "../../src/discovery/PopularAccounts.js";
import { NetworkSuggestions } from "../../src/discovery/NetworkSuggestions.js";

const UA = "fediverse-discovery-check/1.0";
const FEATURED = ["profgalloway.com", "atrupar.com", "reidhoffman.bsky.social", "barackobama.bsky.social", "mollyjongfast.bsky.social", "gtconway.bsky.social", "theathletic.com", "kelseyhightower.com", "anildash.com", "realgdt.bsky.social", "alyankovic.bsky.social", "markhamillofficial.bsky.social", "aoc.bsky.social", "georgetakei.bsky.social", "jay.bsky.team", "mubashariqbal.com", "jluther.net", "blainsmith.com", "straub.dev"];
const memory = new Map<string, string>();
const cache = { get: async (k: string) => memory.get(k) ?? null, set: async (k: string, v: string) => memory.set(k, v) };
const ap = {
  async fetch({ url, accept }: { url: string; accept?: string }) {
    try {
      const r = await fetch(url, { headers: { accept: accept ?? "application/activity+json", "user-agent": UA }, signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { ok: false as const, status: r.status, reason: `HTTP ${r.status}` };
      return { ok: true as const, body: await r.json(), finalUrl: r.url };
    } catch (error) {
      return { ok: false as const, status: 0, reason: String(error) };
    }
  },
};
const appView = appViewGetter("https://public.api.bsky.app", UA);
const consent = new AccountConsentChecker({ ap, appView, cache });
const lists = new FollowLists({ ap, appView, cache });
async function each<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let at = 0;
  await Promise.all(Array.from({ length: size }, async () => { while (at < items.length) { const i = at++; out[i] = await fn(items[i]!); } }));
  return out;
}

const popular = new PopularAccounts({ cache, ap, getJson: (url) => getJson(url, UA) });
const leads = await popular.leads();
const actors = (await each(leads, 6, (lead) => popular.actorFor(lead).catch(() => null))).filter((a): a is string => a !== null);
const dids = (await each(FEATURED, 6, async (actor) => ((await appView("app.bsky.actor.getProfile", { actor }).catch(() => null)) as any)?.did as string | undefined)).filter((d): d is string => Boolean(d));
console.log(`FediDB: ${leads.length} listed, ${actors.length} resolved. Bluesky Directory featured: ${FEATURED.length} listed, ${dids.length} resolved.`);
console.log(`Bluesky's own suggestions: ${(await new NetworkSuggestions({ cache, appView }).leads()).length}`);

const tally = async (label: string, ids: string[]) => {
  const answers = await each(ids, 6, (id) => (id.startsWith("did:") ? consent.checkDid(id) : consent.checkActor(id)));
  const count: Record<string, number> = {};
  for (const a of answers) { const k = a.ok ? "may be suggested" : a.reason; count[k] = (count[k] ?? 0) + 1; }
  console.log(`${label} as suggestions:`, JSON.stringify(count));
};
await tally("FediDB accounts", actors);
await tally("Directory accounts", dids);

async function friends(label: string, followed: string[]) {
  const started = Date.now();
  const at: number[] = [];
  const read = await each(followed, 6, async (id) => { const l = await lists.read(id); at.push(Date.now() - started); return l; });
  const shown = read.filter((l) => l.ok && l.follows.length > 0).length;
  const states: Record<string, number> = {};
  for (const l of read) { const k = l.ok ? (l.follows.length ? "shown" : "follows nobody") : l.reason; states[k] = (states[k] ?? 0) + 1; }
  const counts = new Map<string, number>();
  for (const l of read) if (l.ok) for (const id of l.follows) if (!followed.includes(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
  const shared = [...counts].filter(([, n]) => n >= 2).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const top = shared.slice(0, 40);
  const t = Date.now();
  const checked = await each(top, 24, ([id]) => (id.startsWith("did:") ? consent.checkDid(id) : consent.checkActor(id)));
  console.log(`\n== ${label}: follows ${followed.length}`);
  console.log(`follow lists: ${JSON.stringify(states)}; ${at.filter((ms) => ms <= 4000).length}/${followed.length} within 4 s; all in ${Date.now() - started - (Date.now() - t)} ms`);
  console.log(`shared by 2+: ${shared.length}; first ${top.length} checked in ${Date.now() - t} ms`);
  const no: Record<string, number> = {};
  checked.forEach((a) => { if (!a.ok) no[a.reason] = (no[a.reason] ?? 0) + 1; });
  const yes = top.flatMap(([, n], i) => { const a = checked[i]!; return a.ok ? [`${a.account.handle} (${n})`] : []; });
  console.log(`may be suggested: ${yes.length}; left out: ${JSON.stringify(no)}`);
  console.log(`first 20: ${yes.slice(0, 20).join(", ")}`);
  void shown;
}
await friends("Fediverse, FediDB's top 30", actors.slice(0, 30));
await friends("Bluesky, Directory's featured", dids);
memory.clear();
await friends("Both networks, 10 of each, nothing cached", [...actors.slice(0, 10), ...dids.slice(0, 10)]);
await friends("The same again, cached", [...actors.slice(0, 10), ...dids.slice(0, 10)]);
