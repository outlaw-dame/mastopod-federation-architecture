/**
 * The address of a fediverse account: `@name@` and the server its actor lives on, unless the actor states another one
 * (FEP-2c59 `webfinger`; our Pods state it for people with a domain of their own, Mastodon from 4.6).
 *
 * Anyone can state anything, so another address counts only when its domain names this very actor in turn. That takes
 * one more fetch, and only for the few accounts that state one.
 */
import { asArray, record, type ApReader } from "./AccountConsent.js";

const STATED = ["webfinger", "wf:webfinger", "https://purl.archive.org/socialweb/webfinger#webfinger"];
const ADDRESS = /^(?:acct:)?@?([\w.-]{1,100})@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9])$/iu;

function statedBy(actor: Record<string, unknown>): { user: string; domain: string } | null {
  for (const key of STATED) {
    const [value] = asArray(actor[key]);
    const text = typeof value === "string" ? value : record(value)?.["@value"];
    const match = typeof text === "string" ? ADDRESS.exec(text.trim()) : null;
    if (match) return { user: match[1]!, domain: match[2]!.toLowerCase() };
  }
  return null;
}

/** The ActivityPub actor a WebFinger answer points to, on whatever server: a caller must have that server agree. */
export function selfLink(body: unknown): string | null {
  for (const entry of asArray(record(body)?.["links"])) {
    const link = record(entry);
    if (link?.["rel"] !== "self" || typeof link["href"] !== "string" || !link["href"].startsWith("https://")) continue;
    const type = typeof link["type"] === "string" ? link["type"] : "";
    if (type === "application/activity+json" || type.startsWith("application/ld+json")) return link["href"];
  }
  return null;
}

export async function accountAddress(actor: Record<string, unknown>, actorId: string, ap: ApReader): Promise<string | null> {
  const username = typeof actor["preferredUsername"] === "string" ? actor["preferredUsername"].trim().slice(0, 100) : "";
  if (!username) return null;
  const { host } = new URL(actorId);
  const own = `@${username}@${host}`;
  const stated = statedBy(actor);
  if (!stated || stated.domain === host) return own;
  const acct = `acct:${stated.user}@${stated.domain}`;
  try {
    const fetched = await ap.fetch({
      url: `https://${stated.domain}/.well-known/webfinger?resource=${encodeURIComponent(acct)}`,
      accept: "application/jrd+json, application/json;q=0.5",
    });
    if (!fetched.ok || selfLink(fetched.body) !== actorId) return own;
    const subject = record(fetched.body)?.["subject"];
    return typeof subject === "string" && subject.toLowerCase() === acct.toLowerCase() ? `@${stated.user}@${stated.domain}` : own;
  } catch {
    return own;
  }
}
