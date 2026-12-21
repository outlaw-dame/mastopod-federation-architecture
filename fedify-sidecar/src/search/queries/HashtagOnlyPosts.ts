/**
 * Posts whose author is out of search are indexed only to be found by their
 * hashtags, as on Mastodon. Every query over public-content-v1 other than a
 * hashtag lookup must carry this exclusion.
 */
export const excludeHashtagOnly: Array<Record<string, unknown>> = [{ term: { hashtagOnly: true } }];

/** The same, as a Qdrant filter condition. */
export const excludeHashtagOnlyQdrant: Array<Record<string, unknown>> = [
  { key: 'hashtagOnly', match: { value: true } },
];
