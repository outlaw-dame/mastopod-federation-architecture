/**
 * Hosts a block list must never cut, and relay feeds whose servers count as a relationship.
 *
 * ownHosts: this provider's own names (DOMAIN, BASE_URL, ACTIVITYPODS_URL, the PDS and handle domains, local actor
 * origins) and the hosts of the relay actors we follow (relay.fedi.buzz, relay.toot.io and the like).
 * relayFeedHosts: servers we read through an instance feed (https://relay.fedi.buzz/instance/fedizen.net):
 * a new block on one of them is held for review rather than applied silently.
 */
import { hostOf } from "./FederationBlockSet.js";

function hostsFrom(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(",")
    .map((item) => item.trim().replace(/^\./, ""))
    .map((item) => hostOf(item))
    .filter((item): item is string => item !== null && item.includes("."));
}

export function federationBlockHosts(
  env: NodeJS.ProcessEnv,
  relayActorUrls: readonly string[],
): { ownHosts: string[]; relayFeedHosts: string[]; publicHosts: string[] } {
  const publicHosts = [
    ...hostsFrom(env["DOMAIN"]),
    ...hostsFrom(env["BASE_URL"]),
    ...hostsFrom(env["RAILWAY_PUBLIC_DOMAIN"]),
  ];
  const own = [
    ...publicHosts,
    ...hostsFrom(env["ACTIVITYPODS_URL"]),
    ...hostsFrom(env["AT_PDS_HOSTNAME"]),
    ...hostsFrom(env["AT_HANDLE_DOMAINS"]),
    ...hostsFrom(env["REMOTE_FETCH_LOCAL_ACTOR_ORIGINS"]),
  ];
  const relayFeedHosts: string[] = [];
  for (const url of relayActorUrls) {
    const host = hostOf(url);
    if (host) own.push(host);
    try {
      const match = /^\/instance\/([^/?#]+)/.exec(new URL(url).pathname);
      const feedHost = match ? hostOf(decodeURIComponent(match[1]!)) : null;
      if (feedHost) relayFeedHosts.push(feedHost);
    } catch {
      // Not a URL: nothing to add.
    }
  }
  // Private names (Railway's *.railway.internal, single labels) are never on a list; leave them out.
  const isPublicName = (host: string) => host.includes(".") && !host.endsWith(".internal") && host !== "localhost";
  return {
    ownHosts: [...new Set(own.filter(isPublicName))],
    relayFeedHosts: [...new Set(relayFeedHosts)],
    publicHosts: [...new Set(publicHosts.filter(isPublicName))],
  };
}
