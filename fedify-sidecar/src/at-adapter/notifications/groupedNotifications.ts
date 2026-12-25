/**
 * app.bsky.notification.getGroupedNotifications, the call the Bluesky app's Notifications screen makes since late 2026:
 * the Pod's rows put into the groups the app draws, with the profiles and posts they name beside them.
 *
 * Bluesky still marks the call unstable. The shapes here are those of @atproto/api 0.34.3; the app ignores kinds it
 * does not know.
 */
import type { PodAtprotoNotification } from './AtNotificationXrpc.js';

const NSID = 'app.bsky.notification.getGroupedNotifications';
/** Likes of one post, new followers and so on join one group when this close together, as in the app's own grouping. */
const GROUP_WINDOW_MS = 48 * 60 * 60 * 1000;
/** A group names everyone in it, and brings the views of its newest ten only. */
const VIEWS_PER_GROUP = 10;
const POST_URI_RE = /^at:\/\/did:[^/]+\/app\.bsky\.feed\.post\/[^/]+$/;

/** The Pod's kinds in each of the screen's tabs; null for every kind. */
export const KINDS_OF_FEED: Readonly<Record<string, readonly string[] | null>> = {
  all: null,
  'people-i-follow': null,
  conversations: ['reply', 'mention', 'quote'],
  followers: ['follow'],
  activity: ['status'],
};

type View = Record<string, unknown>;

export interface GroupedViews {
  profiles: ReadonlyMap<string, View>;
  posts: ReadonlyMap<string, View>;
}

export interface NotificationGroup {
  rows: PodAtprotoNotification[];
}

/** What a row may share a group with, or null for a row that stands alone. */
function groupKey(row: PodAtprotoNotification, feed: string): string | null {
  switch (row.kind) {
    case 'favourite':
    case 'reblog':
      return `${row.kind} ${row.reasonSubject}`;
    case 'follow':
      return feed === 'followers' ? null : 'follow';
    case 'status':
      return feed === 'activity' ? null : 'status';
    default:
      return null;
  }
}

/** Whether the app can draw the row: a like or repost needs the post it is about. */
export function isDrawable(row: PodAtprotoNotification): boolean {
  if (row.kind === 'favourite' || row.kind === 'reblog') return !!row.reasonSubject && POST_URI_RE.test(row.reasonSubject);
  if (row.kind === 'follow') return true;
  return POST_URI_RE.test(row.uri);
}

/** Rows, newest first, in groups that keep that order. The same person is in a group of likes, reposts or follows once. */
export function groupRows(rows: readonly PodAtprotoNotification[], feed: string): NotificationGroup[] {
  const groups: NotificationGroup[] = [];
  const open = new Map<string, NotificationGroup>();
  for (const row of rows) {
    const key = groupKey(row, feed);
    const group = key === null ? undefined : open.get(key);
    if (
      group &&
      group.rows[0]!.isRead === row.isRead &&
      Date.parse(group.rows[0]!.createdAt) - Date.parse(row.createdAt) < GROUP_WINDOW_MS
    ) {
      if (row.kind === 'status' || !group.rows.some((other) => other.actorDid === row.actorDid)) group.rows.push(row);
      continue;
    }
    const started = { rows: [row] };
    groups.push(started);
    if (key !== null) open.set(key, started);
  }
  return groups;
}

const parentOf = (post: View | undefined): string | undefined => {
  const reply = (post?.['record'] as View | undefined)?.['reply'] as View | undefined;
  const uri = (reply?.['parent'] as View | undefined)?.['uri'];
  return typeof uri === 'string' && uri.startsWith('at://') ? uri : undefined;
};

/** Every post the groups' rows name, before their parents are known. */
export function postsNamed(rows: readonly PodAtprotoNotification[]): string[] {
  return [...new Set(rows.flatMap((row) => {
    if (row.kind === 'follow') return [];
    return [row.kind === 'favourite' || row.kind === 'reblog' ? row.reasonSubject! : row.uri];
  }))];
}

/** The posts that shown replies, mentions, quotes and new posts answer. */
export function parentsNamed(rows: readonly PodAtprotoNotification[], posts: ReadonlyMap<string, View>): string[] {
  const parents = rows
    .filter((row) => row.kind !== 'favourite' && row.kind !== 'reblog' && row.kind !== 'follow')
    .map((row) => parentOf(posts.get(row.uri)));
  return [...new Set(parents.filter((uri): uri is string => !!uri && !posts.has(uri)))];
}

function kindOf(rows: PodAtprotoNotification[], views: GroupedViews): View {
  const [first] = rows as [PodAtprotoNotification];
  const parent = parentOf(views.posts.get(first.uri));
  switch (first.kind) {
    case 'favourite':
      return { $type: `${NSID}#likeGroup`, post: first.reasonSubject, items: rows.map((row) => ({ actor: row.actorDid })) };
    case 'reblog':
      return { $type: `${NSID}#repostGroup`, post: first.reasonSubject, items: rows.map((row) => ({ actor: row.actorDid })) };
    case 'follow':
      return { $type: `${NSID}#followGroup`, items: rows.map((row) => ({ actor: row.actorDid })) };
    case 'status':
      return {
        $type: `${NSID}#subscribedPostGroup`,
        items: rows.map((row) => {
          const answered = parentOf(views.posts.get(row.uri));
          return { actor: row.actorDid, post: row.uri, ...(answered ? { parent: answered } : {}) };
        }),
      };
    case 'reply':
      return { $type: `${NSID}#replyNotification`, post: first.uri, parent: parent ?? first.reasonSubject };
    default:
      return {
        $type: `${NSID}#${first.kind === 'quote' ? 'quoteNotification' : 'mentionNotification'}`,
        post: first.uri,
        ...(parent ? { parent } : {}),
      };
  }
}

/** The fields of app.bsky.actor.defs#profileViewBasic; getProfiles answers with more. */
const BASIC_PROFILE_FIELDS = [
  'did', 'handle', 'displayName', 'pronouns', 'avatar', 'associated', 'viewer', 'labels', 'createdAt', 'verification', 'status',
] as const;

/** The answer's `groups` and `relatedViews`. A row whose author or post can't be shown is left out. */
export function groupedBody(
  rows: readonly PodAtprotoNotification[],
  feed: string,
  views: GroupedViews,
): { groups: View[]; relatedViews: View[] } {
  const shown = rows.filter((row) => {
    if (!views.profiles.has(row.actorDid)) return false;
    if (row.kind === 'follow') return true;
    if (row.kind === 'favourite' || row.kind === 'reblog') return views.posts.has(row.reasonSubject!);
    // The lexicon wants a reply's parent.
    return views.posts.has(row.uri) && (row.kind !== 'reply' || !!parentOf(views.posts.get(row.uri)) || !!row.reasonSubject);
  });
  const actors = new Set<string>();
  const posts = new Set<string>();
  const groups = groupRows(shown, feed).map(({ rows: members }) => {
    const [first] = members as [PodAtprotoNotification];
    const kind = kindOf(members, views);
    for (const row of members.slice(0, VIEWS_PER_GROUP)) {
      actors.add(row.actorDid);
      for (const uri of postsNamed([row])) posts.add(uri);
      const parent = row.kind === 'favourite' || row.kind === 'reblog' ? undefined : parentOf(views.posts.get(row.uri));
      if (parent) posts.add(parent);
    }
    if (typeof kind['parent'] === 'string') posts.add(kind['parent']);
    return { id: `${first.kind}:${first.id}`, isRead: first.isRead, indexedAt: first.createdAt, count: members.length, kind };
  });
  const relatedViews: View[] = [
    ...[...actors].map((did) => {
      const profile = views.profiles.get(did)!;
      const basic: View = { $type: 'app.bsky.actor.defs#profileViewBasic' };
      for (const field of BASIC_PROFILE_FIELDS) if (profile[field] !== undefined) basic[field] = profile[field];
      return basic;
    }),
    ...[...posts].map((uri) => {
      const post = views.posts.get(uri);
      return post
        ? { ...post, $type: 'app.bsky.feed.defs#postView' }
        : { $type: 'app.bsky.feed.defs#notFoundPost', uri, notFound: true };
    }),
  ];
  return { groups, relatedViews };
}
