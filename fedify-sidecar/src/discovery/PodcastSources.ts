/**
 * Where podcast episodes come from: the platforms on both networks, each read through what it shows everyone.
 *
 *  - Castopod: the index of all its shows (index.castopod.org), then each show's own server over ActivityPub, for how
 *    many follow it and for its newest episodes. Servers don't say how often an episode was heard or liked.
 *  - PeerTube: Framasoft's search across servers (sepiasearch.org), with each video's views and likes. Only videos that
 *    call themselves a podcast.
 *  - Funkwhale: the podcast channels of the servers named, with their subscribers and downloads. Most servers show
 *    them only to people signed in, and there is no search across servers.
 *  - TrueFans: its public list of shows by plays, and each episode's plays and boosts. It speaks ActivityPub for its
 *    listeners' activity; its shows have no actors of their own.
 *  - ATProto: VoxPort's records (live.voxport.podcast.*), from the repos a relay lists, with their likes and how many
 *    follow the person who publishes them.
 *
 * Every source gives episodes of the last MAX_AGE_MS that aren't marked explicit, at most a few of each show.
 */
import { asArray, DID_PATTERN, httpsUrl, plainText, record, type ApReader, type AppViewGet, type DiscoveryCache } from "./AccountConsent.js";
import { hiddenByLabel } from "./PopularPosts.js";
import { KeptList } from "./KeptList.js";
import { languageCode } from "./Languages.js";

const DAY_MS = 24 * 60 * 60 * 1000;
export const MAX_AGE_MS = 60 * DAY_MS;
const EPISODES_PER_SHOW = 3;
const CONCURRENCY = 6;

export type PodcastPlatform = "castopod" | "peertube" | "funkwhale" | "truefans" | "voxport";

export interface PodcastEpisode {
  platform: PodcastPlatform;
  protocol: "ap" | "at";
  /** Its web page. */
  url: string;
  title: string;
  description: string | null;
  image: string | null;
  /** Its sound file; null when only its page plays it. */
  audio: string | null;
  durationSeconds: number | null;
  publishedAt: string;
  show: string;
  /** Who publishes it, when that is an account people can open: its actor URI or DID, and its handle. */
  account: { id: string; handle: string | null } | null;
  /** The server its records are on, where neither its page nor its account says so; for blocks, not listed. */
  server?: string;
  langs: string[];
  /** The people who follow the show, or how often it was played, as its platform counts. */
  audience: number;
  /** What this episode itself collected: plays, and likes, boosts or shares. */
  plays: number;
  likes: number;
}

export interface PodcastSource {
  platform: PodcastPlatform;
  /** The host asked first: when this server blocks it, the platform is left out. */
  host: string;
  read(now: number): Promise<PodcastEpisode[]>;
}

/** Reads JSON from a public https address, up to a size. */
export type PublicJson = (url: string, maxBytes?: number) => Promise<unknown>;

export interface SourceDeps {
  /** For the addresses written here. */
  getJson: PublicJson;
  /** For addresses others wrote, such as a person's data server: public addresses only, checked when connecting. */
  getOutsideJson: PublicJson;
  /** Signed as this server, with its blocks and limits per server. */
  ap: ApReader;
  appView: AppViewGet;
  cache: DiscoveryCache;
  onError?: (part: string, error: unknown) => void;
}

const MEGABYTE = 1024 * 1024;

const text = (value: unknown, max = 300): string | null => plainText(value, max);
const count = (value: unknown): number => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
};
const isRecent = (at: number, now: number) => Number.isFinite(at) && at <= now + 5 * 60_000 && now - at <= MAX_AGE_MS;
const saysYes = (value: unknown) => value === true || value === 1 || (typeof value === "string" && /^(?:yes|true|explicit)$/iu.test(value.trim()));
const languages = (value: unknown) => {
  const code = languageCode(value);
  return code ? [code] : [];
};

/** "01:04:39", "23:49" or seconds. Exported for tests. */
export function seconds(value: unknown): number | null {
  if (typeof value === "number") return value > 0 && Number.isFinite(value) ? Math.round(value) : null;
  if (typeof value !== "string" || !/^\d+(?::\d{1,2}){0,2}(?:\.\d+)?$/u.test(value.trim())) return null;
  return Math.round(value.trim().split(":").reduce((sum, part) => sum * 60 + Number(part), 0)) || null;
}

/** What each item gives; those that fail are left out. When all of them do, so does the whole, and what was kept stays. */
async function each<T, R>(items: T[], read: (item: T) => Promise<R[]>, onError?: (error: unknown) => void, together = CONCURRENCY): Promise<R[]> {
  const out: R[] = [];
  const errors: unknown[] = [];
  for (let start = 0; start < items.length; start += together) {
    const answers = await Promise.allSettled(items.slice(start, start + together).map(read));
    for (const answer of answers) {
      if (answer.status === "fulfilled") out.push(...answer.value);
      else {
        errors.push(answer.reason);
        onError?.(answer.reason);
      }
    }
  }
  if (errors.length && errors.length === items.length) throw errors[0];
  return out;
}

// --- Castopod ---------------------------------------------------------------------------------------------------

const CASTOPOD_INDEX = "https://index.castopod.org/podcastindex.json";
/** Shows without an episode for longer than this aren't asked how many follow them. */
const CASTOPOD_ACTIVE_MS = 45 * DAY_MS;
const CASTOPOD_SHOWS_ASKED = 500;
const CASTOPOD_SHOWS_READ = 40;
const CASTOPOD_FOLLOWERS = 20;

interface CastopodShow { actor: string; title: string; langs: string[]; followers: number }

/** The active shows of the index, those with the newest episodes first. Exported for tests. */
export function castopodShows(body: unknown, now: number): Omit<CastopodShow, "followers">[] {
  return asArray(body).flatMap((raw) => {
    const show = record(raw);
    const actor = httpsUrl(show?.["link"]);
    const title = text(show?.["title"]);
    const newest = Number(show?.["newestItemPubdate"]) * 1000;
    if (!actor || !/\/@[\w.-]+$/u.test(actor) || !title || saysYes(show!["explicit"]) || saysYes(show!["dead"])) return [];
    return newest <= now + DAY_MS && now - newest <= CASTOPOD_ACTIVE_MS ? [{ actor, title, langs: languages(show!["language"]), newest }] : [];
  }).sort((a, b) => b.newest - a.newest).slice(0, CASTOPOD_SHOWS_ASKED).map(({ newest: _newest, ...show }) => show);
}

/** Episodes as a Castopod server lists them over ActivityPub (PodcastEpisode). Exported for tests. */
export function castopodEpisodes(body: unknown, show: CastopodShow, now: number): PodcastEpisode[] {
  const { host, pathname } = new URL(show.actor);
  return asArray(record(body)?.["orderedItems"]).flatMap((raw): PodcastEpisode[] => {
    const item = record(raw);
    const audio = record(item?.["audio"]);
    const url = httpsUrl(item?.["id"]);
    const title = text(audio?.["name"]);
    const at = Date.parse(String(item?.["published"]));
    // Some servers list another show's episodes too.
    if (item?.["type"] !== "PodcastEpisode" || !url?.startsWith(`${show.actor}/`) || !title || !isRecent(at, now)) return [];
    return [{
      platform: "castopod", protocol: "ap", url, title,
      description: text(record(item["description"])?.["content"]),
      image: httpsUrl(record(item["image"])?.["url"]),
      audio: httpsUrl(audio!["url"]),
      durationSeconds: seconds(audio!["duration"]),
      publishedAt: new Date(at).toISOString(),
      show: show.title,
      account: { id: show.actor, handle: `${pathname.split("/").pop()!}@${host}` },
      langs: show.langs, audience: show.followers, plays: 0, likes: 0,
    }];
  }).slice(0, EPISODES_PER_SHOW);
}

function castopod({ getJson, ap, cache, onError }: SourceDeps): PodcastSource {
  const read = async (url: string) => {
    const answer = await ap.fetch({ url });
    if (!answer.ok) throw new Error(`${new URL(url).host}: ${answer.reason}`);
    return answer.body;
  };
  // Asking hundreds of servers takes a while, and how many follow a show changes slowly.
  const followed = new KeptList<CastopodShow[]>({
    cache, key: "discovery:podcasts:castopod-shows:v1", freshMs: DAY_MS, keepSeconds: 7 * 24 * 60 * 60,
    onError: (error) => onError?.("castopod shows", error),
    build: async () => {
      const shows = castopodShows(await getJson(CASTOPOD_INDEX, 16 * MEGABYTE), Date.now());
      let failed = 0;
      const value = await each(shows, async (show) => {
        const followers = count(record(await read(`${show.actor}/followers`))?.["totalItems"]);
        return followers >= CASTOPOD_FOLLOWERS ? [{ ...show, followers }] : [];
      }, () => { failed += 1; }, 2 * CONCURRENCY);
      value.sort((a, b) => b.followers - a.followers);
      // Some servers are always gone; when most are, the fault is here.
      return { value, complete: value.length > 0 && failed < shows.length / 2 };
    },
  });
  return {
    platform: "castopod",
    host: "index.castopod.org",
    read: async (now) => each((await followed.get()).slice(0, CASTOPOD_SHOWS_READ),
      async (show) => castopodEpisodes(await read(`${show.actor}/episodes?page=1`), show, now)),
  };
}

// --- PeerTube ---------------------------------------------------------------------------------------------------

const SEPIA = "https://sepiasearch.org/api/v1/search/videos";
const PEERTUBE_VIEWS = 10;
const PEERTUBE_LIKES = 2;
/** Shorter videos are clips of a podcast. */
const PEERTUBE_SECONDS = 5 * 60;

/** Videos that call themselves a podcast, in their name, channel or tags. Exported for tests. */
export function peertubeEpisodes(body: unknown, now: number): PodcastEpisode[] {
  return asArray(record(body)?.["data"]).flatMap((raw): PodcastEpisode[] => {
    const video = record(raw);
    const channel = record(video?.["channel"]);
    const url = httpsUrl(video?.["url"]);
    const title = text(video?.["name"]);
    const show = text(channel?.["displayName"]);
    const actor = httpsUrl(channel?.["url"]);
    const at = Date.parse(String(video?.["publishedAt"]));
    if (!url || !title || !show || !actor || video!["nsfw"] !== false || video!["isLive"] === true || !isRecent(at, now)) return [];
    if (![title, show, ...asArray(video!["tags"])].some((said) => typeof said === "string" && /podcast/iu.test(said))) return [];
    const plays = count(video!["views"]);
    const likes = count(video!["likes"]);
    const duration = seconds(video!["duration"]);
    if ((plays < PEERTUBE_VIEWS && likes < PEERTUBE_LIKES) || !duration || duration < PEERTUBE_SECONDS) return [];
    const preview = video!["previewPath"];
    return [{
      platform: "peertube", protocol: "ap", url, title,
      description: text(video!["truncatedDescription"]),
      image: httpsUrl(typeof preview === "string" && preview.startsWith("/") ? new URL(preview, url).href : video!["previewUrl"]),
      audio: null, durationSeconds: duration, publishedAt: new Date(at).toISOString(), show,
      account: { id: actor, handle: `@${String(channel!["name"])}@${new URL(actor).host}` },
      langs: languages(record(video!["language"])?.["id"]),
      audience: 0, plays, likes,
    }];
  });
}

function peertube({ getJson, onError }: SourceDeps): PodcastSource {
  return {
    platform: "peertube",
    host: "sepiasearch.org",
    read: async (now) => {
      const since = encodeURIComponent(new Date(now - MAX_AGE_MS).toISOString());
      const found = await each(["search=podcast", "tagsOneOf[]=podcast"], async (what) =>
        peertubeEpisodes(await getJson(`${SEPIA}?${what}&startDate=${since}&sort=-publishedAt&count=100&nsfw=false&isLive=false`, 4 * MEGABYTE), now),
      (error) => onError?.("peertube", error));
      return [...new Map(found.map((episode) => [episode.url, episode])).values()];
    },
  };
}

// --- Funkwhale --------------------------------------------------------------------------------------------------

const FUNKWHALE_SHOWS = 10;

/** A channel's newest tracks. Exported for tests. */
export function funkwhaleEpisodes(body: unknown, host: string, channel: Record<string, unknown>, now: number): PodcastEpisode[] {
  const artist = record(channel["artist"]);
  const show = text(artist?.["name"]);
  if (!show) return [];
  const actor = record(channel["actor"]);
  const actorUri = httpsUrl(actor?.["fid"]);
  // A feed the server copied has an actor named after nobody.
  const own = actorUri && !/\/rssfeed-/u.test(actorUri) && typeof actor!["full_username"] === "string";
  const cover = (thing: Record<string, unknown> | null) => {
    const urls = record(record(thing?.["cover"])?.["urls"]);
    return httpsUrl(urls?.["large_square_crop"]) ?? httpsUrl(urls?.["original"]);
  };
  return asArray(record(body)?.["results"]).flatMap((raw): PodcastEpisode[] => {
    const track = record(raw);
    const title = text(track?.["title"]);
    const at = Date.parse(String(track?.["creation_date"]));
    const id = Number(track?.["id"]);
    if (!title || !Number.isInteger(id) || track!["is_playable"] !== true || !isRecent(at, now)) return [];
    const listen = track!["listen_url"];
    return [{
      platform: "funkwhale", protocol: "ap", url: `https://${host}/library/tracks/${id}`, title,
      description: text(record(track!["description"])?.["text"]),
      image: cover(track) ?? cover(artist),
      audio: typeof listen === "string" && listen.startsWith("/") ? new URL(listen, `https://${host}`).href : null,
      durationSeconds: seconds(record(asArray(track!["uploads"])[0])?.["duration"]),
      publishedAt: new Date(at).toISOString(), show,
      account: own ? { id: actorUri, handle: `@${String(actor!["full_username"])}` } : null,
      langs: languages(record(channel["metadata"])?.["language"]),
      audience: count(channel["subscriptions_count"]) + count(channel["downloads_count"]),
      plays: count(track!["downloads_count"]), likes: 0,
    }];
  }).slice(0, EPISODES_PER_SHOW);
}

function funkwhale(host: string, { getJson, onError }: SourceDeps): PodcastSource {
  const api = `https://${host}/api/v2`;
  return {
    platform: "funkwhale",
    host,
    read: async (now) => {
      const channels = asArray(record(await getJson(`${api}/channels/?content_category=podcast&ordering=-modification_date&page_size=50`))?.["results"])
        .map(record).filter((channel): channel is Record<string, unknown> => channel !== null);
      const audience = (channel: Record<string, unknown>) => count(channel["subscriptions_count"]) + count(channel["downloads_count"]);
      const popular = channels.filter((channel) => audience(channel) > 0 && /^[\w-]+$/u.test(String(channel["uuid"]))
        && isRecent(Date.parse(String(record(channel["artist"])?.["modification_date"])), now))
        .sort((a, b) => audience(b) - audience(a)).slice(0, FUNKWHALE_SHOWS);
      return each(popular, async (channel) => funkwhaleEpisodes(
        await getJson(`${api}/tracks/?channel=${String(channel["uuid"])}&ordering=-creation_date&page_size=${EPISODES_PER_SHOW}`), host, channel, now),
      (error) => onError?.("funkwhale channel", error));
    },
  };
}

// --- TrueFans ---------------------------------------------------------------------------------------------------

const TRUEFANS = "https://api.truefans.fm/v1";
const TRUEFANS_SHOWS = 20;
const TRUEFANS_PLAYS = 50;

const trueFansPicture = (value: unknown): string | null =>
  typeof value !== "string" || !value ? null : httpsUrl(/^https?:/iu.test(value) ? value : new URL(value.replace(/^\/+/u, ""), "https://cdn.truefans.fm/").href);

/** A show's newest episodes. Exported for tests. */
export function trueFansEpisodes(body: unknown, show: Record<string, unknown>, now: number): PodcastEpisode[] {
  const name = text(show["title"]);
  const slug = show["slug"];
  if (!name || typeof slug !== "string" || !/^[\p{L}\p{N}_-]+$/u.test(slug)) return [];
  return asArray(record(record(body)?.["data"])?.["episodes"]).flatMap((raw): PodcastEpisode[] => {
    const episode = record(raw);
    const itunes = record(episode?.["itunes"]);
    const title = text(episode?.["title"]);
    const id = String(episode?.["_id"]);
    const at = Date.parse(String(episode?.["pubDate"]));
    if (!title || !/^[\da-f]{24}$/u.test(id) || saysYes(itunes?.["explicit"]) || episode!["type"] === "trailer" || !isRecent(at, now)) return [];
    const enclosure = record(episode!["enclosure"]);
    return [{
      platform: "truefans", protocol: "ap", url: `https://truefans.fm/${encodeURIComponent(slug)}/${id}`, title,
      description: text(itunes?.["summary"] ?? episode!["description"]),
      image: trueFansPicture(itunes?.["image"]) ?? trueFansPicture(record(show["image"])?.["url"]),
      audio: String(enclosure?.["type"]).startsWith("audio/") ? httpsUrl(enclosure!["url"]) : null,
      durationSeconds: seconds(itunes?.["duration"]),
      publishedAt: new Date(at).toISOString(), show: name, account: null,
      langs: languages(show["language"]),
      audience: count(show["playCount"]) + count(show["subscriptionCount"]),
      plays: count(episode!["playCount"]), likes: count(episode!["boostCount"]) + count(episode!["clipCount"]),
    }];
  }).slice(0, EPISODES_PER_SHOW);
}

function trueFans({ getJson, onError }: SourceDeps): PodcastSource {
  return {
    platform: "truefans",
    host: "truefans.fm",
    read: async (now) => {
      const shows = asArray(record(record(await getJson(`${TRUEFANS}/podcasts?sort=-playCount&limit=60`, 4 * MEGABYTE))?.["data"])?.["podcasts"])
        .map(record).filter((show): show is Record<string, unknown> => show !== null && /^[\da-f]{24}$/u.test(String(show["_id"]))
          && !saysYes(record(show["itunes"])?.["explicit"]) && count(show["playCount"]) >= TRUEFANS_PLAYS
          && isRecent(Date.parse(String(show["lastBuildDate"])), now))
        // Its order is a little out of date.
        .sort((a, b) => count(b["playCount"]) - count(a["playCount"])).slice(0, TRUEFANS_SHOWS);
      return each(shows, async (show) => trueFansEpisodes(
        await getJson(`${TRUEFANS}/podcasts/${String(show["_id"])}/episodes?limit=${EPISODES_PER_SHOW}&sort=-pubDate`), show, now),
      (error) => onError?.("truefans show", error));
    },
  };
}

// --- ATProto ----------------------------------------------------------------------------------------------------

const RELAY = "https://relay1.us-east.bsky.network";
const VOXPORT = "live.voxport.podcast";
const VOXPORT_REPOS = 200;
const VOXPORT_FOLLOWERS = 100;

interface AtRecord { uri: string; value: Record<string, unknown> }

/** A publisher's episodes, with the shows they belong to. Exported for tests. */
export function voxportEpisodes(
  episodes: AtRecord[], series: AtRecord[], owner: { did: string; pds: string; handle: string | null; avatar: string | null; followers: number }, likes: ReadonlyMap<string, number>, now: number,
): PodcastEpisode[] {
  const shows = new Map(series.map(({ uri, value }) => [uri, value]));
  const picture = (value: unknown): string | null => {
    const cid = record(record(value)?.["ref"])?.["$link"];
    return typeof cid === "string" ? httpsUrl(`${owner.pds}/xrpc/com.atproto.sync.getBlob?did=${encodeURIComponent(owner.did)}&cid=${encodeURIComponent(cid)}`) : null;
  };
  return episodes.flatMap(({ uri, value }): PodcastEpisode[] => {
    const show = shows.get(String(record(value["series"])?.["uri"]));
    const handle = show?.["handle"];
    const title = text(value["title"]);
    const name = text(show?.["title"]);
    // Without a time of publication it is a draft.
    const at = Date.parse(String(value["publishedAt"]));
    if (!show || !title || !name || typeof handle !== "string" || !/^[\w-]{1,64}$/u.test(handle) || !isRecent(at, now)) return [];
    if (saysYes(show["explicit"]) || saysYes(value["explicit"]) || value["episodeType"] === "trailer") return [];
    return [{
      // VoxPort's pages of single episodes have addresses only it knows, so this is the show's page there.
      platform: "voxport", protocol: "at", url: `https://voxport.live/p/${handle}`, title,
      description: text(value["summary"]),
      image: picture(value["image"]) ?? picture(show["cover"]) ?? owner.avatar, // most shows keep their cover to VoxPort
      audio: httpsUrl(value["audioUrl"]) ?? picture(value["audio"]),
      durationSeconds: seconds(value["duration"]),
      publishedAt: new Date(at).toISOString(), show: name,
      account: { id: owner.did, handle: owner.handle },
      server: owner.pds,
      langs: languages(show["language"]),
      audience: owner.followers, plays: 0, likes: likes.get(uri) ?? 0,
    }];
  }).sort((a, b) => b.publishedAt.localeCompare(a.publishedAt)).slice(0, EPISODES_PER_SHOW);
}

function voxport({ getJson, getOutsideJson, appView, onError }: SourceDeps): PodcastSource {
  const repos = async (collection: string): Promise<string[]> =>
    asArray(record(await getJson(`${RELAY}/xrpc/com.atproto.sync.listReposByCollection?collection=${VOXPORT}.${collection}&limit=${VOXPORT_REPOS}`))?.["repos"])
      .flatMap((repo) => { const did = record(repo)?.["did"]; return typeof did === "string" && DID_PATTERN.test(did) ? [did] : []; });
  const pdsOf = async (did: string): Promise<string> => {
    const document = did.startsWith("did:plc:")
      ? await getJson(`https://plc.directory/${did}`)
      : await getOutsideJson(`https://${decodeURIComponent(did.slice("did:web:".length))}/.well-known/did.json`);
    const service = asArray(record(document)?.["service"]).map(record).find((entry) => String(entry?.["id"]).endsWith("#atproto_pds"));
    const pds = httpsUrl(service?.["serviceEndpoint"]);
    if (!pds) throw new Error(`no data server for ${did}`);
    return new URL(pds).origin;
  };
  const records = async (pds: string, did: string, collection: string): Promise<AtRecord[]> =>
    asArray(record(await getOutsideJson(`${pds}/xrpc/com.atproto.repo.listRecords?repo=${encodeURIComponent(did)}&collection=${VOXPORT}.${collection}&limit=100`, 4 * MEGABYTE))?.["records"])
      .flatMap((raw) => {
        const entry = record(raw);
        const value = record(entry?.["value"]);
        return typeof entry?.["uri"] === "string" && value ? [{ uri: entry["uri"], value }] : [];
      });
  return {
    platform: "voxport",
    host: "voxport.live",
    read: async (now) => {
      const publishers = await repos("episode");
      const likes = new Map<string, number>();
      const liked = await repos("like").then((dids) => each(dids, async (did) => {
        // One like of each person for each episode.
        const uris = (await records(await pdsOf(did), did, "like")).map(({ value }) => record(value["subject"])?.["uri"]);
        return [...new Set(uris.filter((uri): uri is string => typeof uri === "string"))];
      })).catch((error) => { onError?.("voxport likes", error); return []; });
      for (const uri of liked) likes.set(uri, (likes.get(uri) ?? 0) + 1);

      const profiles = new Map<string, Record<string, unknown>>();
      for (let start = 0; start < publishers.length; start += 25) {
        const answer = record(await appView("app.bsky.actor.getProfiles", { actors: publishers.slice(start, start + 25) }));
        for (const profile of asArray(answer?.["profiles"]).map(record)) if (typeof profile?.["did"] === "string") profiles.set(profile["did"], profile);
      }
      // One whose labels can't be read isn't shown, as with posts.
      const shown = publishers.filter((did) => {
        const profile = profiles.get(did);
        return profile && !hiddenByLabel(profile) && count(profile["followersCount"]) >= VOXPORT_FOLLOWERS;
      });
      return each(shown, async (did) => {
        const pds = await pdsOf(did);
        const [episodes, series] = await Promise.all([records(pds, did, "episode"), records(pds, did, "series")]);
        const profile = profiles.get(did)!;
        const handle = typeof profile["handle"] === "string" && profile["handle"] !== "handle.invalid" ? profile["handle"] : null;
        return voxportEpisodes(episodes, series, { did, pds, handle, avatar: httpsUrl(profile["avatar"]), followers: count(profile["followersCount"]) }, likes, now);
      }, (error) => onError?.("voxport publisher", error));
    },
  };
}

/** Every platform, with the Funkwhale servers to ask. */
export function podcastSources(deps: SourceDeps, funkwhaleServers: string[]): PodcastSource[] {
  return [castopod(deps), trueFans(deps), peertube(deps), voxport(deps), ...funkwhaleServers.map((host) => funkwhale(host, deps))];
}
