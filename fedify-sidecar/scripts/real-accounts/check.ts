/** Why popular fediverse accounts can't be read without a signature. Totals by server and status only. */
import { getJson } from "../../src/discovery/createDiscovery.js";
import { parsePopularAccounts, actorFromWebfinger } from "../../src/discovery/PopularAccounts.js";
const UA = "fediverse-discovery-check/1.0";
const leads = parsePopularAccounts(await getJson("https://api.fedidb.org/v1/popular-accounts", UA));
const seen: Record<string, number> = {};
await Promise.all(leads.map(async ({ acct }) => {
  const host = acct.split("@")[1]!;
  const get = async (url: string, accept: string) => { try { const r = await fetch(url, { headers: { accept, "user-agent": UA }, signal: AbortSignal.timeout(10000) }); return { s: r.status, b: r.ok ? await r.json().catch(() => null) : (await r.text()).slice(0, 80) }; } catch (e) { return { s: String(e).slice(0, 60), b: null }; } };
  const w = await get(`https://${host}/.well-known/webfinger?resource=acct:${acct}`, "application/jrd+json");
  const actor = actorFromWebfinger(w.b, host);
  const a = actor ? await get(actor, "application/activity+json") : { s: "-", b: "" };
  const k = `${host} webfinger ${w.s} actor ${a.s} ${typeof a.b === "string" ? a.b.replace(/\s+/g, " ") : `indexable=${(a.b as any)?.indexable}`}`;
  seen[k] = (seen[k] ?? 0) + 1;
}));
for (const [k, n] of Object.entries(seen).sort((a, b) => b[1] - a[1])) console.log("RESULT", n, k);
