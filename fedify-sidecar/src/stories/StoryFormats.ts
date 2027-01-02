/**
 * Stories from other apps and servers, each network's formats read into one shape for the Pod:
 *
 *   ATProto      so.sprk.story.post (Spark), blue.flashes.story.post (Flashes, Skeets, Presently) and
 *                social.grain.story (Grain): public records in the author's own repo.
 *   ActivityPub  Pixelfed's Story: followers' servers get an `Add` that holds a bearcap, the story's address and the
 *                key to fetch it with, and a `Delete` when it is over. Our own Pods send it this way too.
 *
 * Pure: what is read here has already been verified (a signed commit, a signed activity).
 */

export const STORY_COLLECTIONS = ["so.sprk.story.post", "blue.flashes.story.post", "social.grain.story"] as const;
const COLLECTIONS: ReadonlySet<string> = new Set(STORY_COLLECTIONS);

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_ALT = 2_000;
const MAX_TEXT = 1_000;
const MAX_URL = 2_048;
const CID = /^[a-z0-9]{8,128}$/u;
const TOKEN = /^[\w.~+/-]{8,512}=*$/u;

type Json = Record<string, unknown>;

export type StoryWarning = "nudity" | "sexual" | "graphic-media";

export interface OutsideStory {
  /** Its at:// URI, or the id it has on its own server. */
  uri: string;
  /** The author's DID or actor address. */
  author: string;
  type: "image" | "video";
  /** A blob in the author's repo, or the file's address on their server. */
  media: { cid: string } | { url: string };
  mediaType: string | null;
  alt: string;
  /** Words that can be tapped or filtered: hashtags and links. */
  text: string;
  warning: StoryWarning | null;
  /** Null where its format doesn't say. */
  seconds: number | null;
  width: number | null;
  height: number | null;
  createdAt: string;
  expiresAt: string;
}

const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const objectOf = (value: unknown): Json => (isObject(value) ? value : {});
const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : value === undefined || value === null ? [] : [value]);

function words(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  // eslint-disable-next-line no-control-regex -- they are what is taken out
  const clean = value.replace(/\r\n?/gu, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/gu, " ").trim();
  return [...clean].slice(0, max).join("");
}

const size = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 1 && value <= 20_000 ? Math.round(value) : null;

const httpsUrl = (value: unknown): URL | null => {
  if (typeof value !== "string" || value.length > MAX_URL || !URL.canParse(value)) return null;
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password ? url : null;
};

/** When it was posted and until when it is up: a day at most, from now at the latest. Null when it is over. */
function lifetime(created: unknown, ends: number | null, now: number): Pick<OutsideStory, "createdAt" | "expiresAt"> | null {
  const said = typeof created === "string" ? Date.parse(created) : NaN;
  if (Number.isNaN(said)) return null;
  const from = Math.min(said, now);
  const to = Math.min(ends ?? Infinity, from + DAY_MS);
  return to > now ? { createdAt: new Date(from).toISOString(), expiresAt: new Date(to).toISOString() } : null;
}

const WARNINGS: Record<string, StoryWarning> = {
  porn: "sexual", sexual: "sexual", nudity: "nudity", "graphic-media": "graphic-media", gore: "graphic-media", nsfl: "graphic-media",
};

/** The strongest warning the author gave it. */
function selfWarning(labels: unknown): StoryWarning | null {
  const given = listOf(objectOf(labels)["values"]).map((label) => WARNINGS[String(objectOf(label)["val"])]);
  return given.find((one) => one === "graphic-media") ?? given.find((one) => one === "sexual") ?? given.find(Boolean) ?? null;
}

function blobOf(value: unknown): { cid: string; mediaType: string | null } | null {
  const blob = objectOf(value);
  const cid = objectOf(blob["ref"])["$link"];
  if (typeof cid !== "string" || !CID.test(cid)) return null;
  return { cid, mediaType: typeof blob["mimeType"] === "string" ? blob["mimeType"].slice(0, 100) : null };
}

const isVideo = (type: string | null) => !!type && type.startsWith("video/");

export const isStoryCollection = (collection: unknown): boolean => typeof collection === "string" && COLLECTIONS.has(collection);

/** A story record of someone's repo; null when it isn't one that can be shown, or is over. */
export function storyFromRecord(did: string, collection: string, rkey: string, value: unknown, now = Date.now()): OutsideStory | null {
  if (!isStoryCollection(collection) || !isObject(value)) return null;
  let blob: ReturnType<typeof blobOf> = null;
  let alt: unknown;
  let text = "";
  let shape: Json = {};
  let seconds: number | null = null;
  let ends: number | null = null;
  const warning = selfWarning(value["labels"]);

  if (collection === "so.sprk.story.post") {
    const media = objectOf(value["media"]);
    blob = blobOf(media["$type"] === "so.sprk.media.video" ? media["video"] : media["image"]);
    alt = media["alt"];
    shape = objectOf(media["aspectRatio"]);
  } else if (collection === "blue.flashes.story.post") {
    blob = blobOf(value["image"]);
    text = words(value["text"], MAX_TEXT);
    const minutes = value["expiresInMinutes"];
    if (typeof minutes === "number" && minutes > 0) ends = Date.parse(String(value["createdAt"])) + minutes * 60_000;
  } else {
    const video = objectOf(value["video"]);
    blob = blobOf(video["file"]) ?? blobOf(value["media"]);
    alt = value["alt"];
    shape = objectOf(value["aspectRatio"]);
    const ms = video["duration"];
    if (typeof ms === "number" && ms > 0) seconds = Math.min(300, Math.ceil(ms / 1000));
    text = words(listOf(value["links"]).map((link) => objectOf(link)["tag"])
      .filter((tag): tag is string => typeof tag === "string" && /^[\p{L}\p{N}_]+$/u.test(tag)).map((tag) => `#${tag}`).join(" "), MAX_TEXT);
  }

  const up = lifetime(value["createdAt"], ends, now);
  if (!blob || !up || (blob.mediaType !== null && !/^(image|video)\//u.test(blob.mediaType))) return null;
  return {
    uri: `at://${did}/${collection}/${rkey}`,
    author: did,
    type: isVideo(blob.mediaType) ? "video" : "image",
    media: { cid: blob.cid },
    mediaType: blob.mediaType,
    alt: words(alt, MAX_ALT),
    text,
    warning,
    seconds,
    width: size(shape["width"]),
    height: size(shape["height"]),
    ...up,
  };
}

const typesOf = (value: unknown): unknown[] => listOf(objectOf(value)["type"]);
const isStory = (value: unknown): boolean => typesOf(value).includes("Story");

export type StoryNotice =
  /** Where to fetch the story, and with which key. */
  | { kind: "add"; uri: string; url: string; key: string }
  | { kind: "delete"; uri: string }
  /** About a story, but nothing that can be used: it goes no further. */
  | { kind: "none" };

/**
 * What an activity says about a story of its sender's, or null when it isn't about one. Everything it names must be on
 * the sender's own server.
 */
export function storyNoticeOf(activity: Json, actorUri: string): StoryNotice | null {
  const [type] = typesOf(activity);
  if ((type !== "Add" && type !== "Delete") || !isStory(activity["object"])) return null;
  const object = objectOf(activity["object"]);
  const host = httpsUrl(actorUri)?.host;
  const uri = httpsUrl(object["id"]);
  if (!host || uri?.host !== host) return { kind: "none" };
  if (type === "Delete") return { kind: "delete", uri: object["id"] as string };
  // bear:?t=<key>&u=<address>
  const bearcap = typeof object["object"] === "string" ? /^bear:\?([^#]{1,4096})$/u.exec(object["object"])?.[1] ?? "" : "";
  const part = (name: string) => bearcap.split("&").find((one) => one.startsWith(`${name}=`))?.slice(name.length + 1) ?? "";
  const url = httpsUrl(part("u"));
  return url?.host === host && TOKEN.test(part("t")) ? { kind: "add", uri: object["id"] as string, url: url.href, key: part("t") } : { kind: "none" };
}

const idOf = (value: unknown): unknown => (typeof value === "string" ? value : objectOf(value)["id"]);

/** The story its server gave for a notice; null when it isn't the one announced, can't be shown, or is over. */
export function storyFromActivityPub(document: unknown, notice: { uri: string }, actorUri: string, now = Date.now()): OutsideStory | null {
  if (!isObject(document) || !isStory(document) || document["id"] !== notice.uri || idOf(document["attributedTo"]) !== actorUri) return null;
  const attachment = objectOf(listOf(document["attachment"])[0]);
  const file = httpsUrl(attachment["url"]);
  const ends = Date.parse(String(document["expiresAt"]));
  const up = lifetime(document["published"], Number.isNaN(ends) ? null : ends, now);
  const mediaType = typeof attachment["mediaType"] === "string" ? attachment["mediaType"].slice(0, 100) : null;
  const video = attachment["type"] === "Video" || isVideo(mediaType);
  if (!file || !up || (!video && attachment["type"] !== "Image" && !mediaType?.startsWith("image/"))) return null;
  const { duration } = document;
  const tapped = listOf(document["overlays"]).map(objectOf)
    .filter((overlay) => overlay["type"] === "hashtag" || overlay["type"] === "url")
    .map((overlay) => {
      const content = words(overlay["content"], MAX_TEXT);
      return overlay["type"] === "hashtag" && content && !content.startsWith("#") ? `#${content}` : content;
    });
  return {
    uri: notice.uri,
    author: actorUri,
    type: video ? "video" : "image",
    media: { url: file.href },
    mediaType,
    alt: words(attachment["name"], MAX_ALT),
    text: words(tapped.filter(Boolean).join(" "), MAX_TEXT),
    // Pixelfed's stories have no warning; a server that marks one as sensitive is heard.
    warning: document["sensitive"] === true ? "sexual" : null,
    seconds: typeof duration === "number" && duration >= 1 ? Math.min(300, Math.ceil(duration)) : null,
    width: size(attachment["width"]),
    height: size(attachment["height"]),
    ...up,
  };
}
