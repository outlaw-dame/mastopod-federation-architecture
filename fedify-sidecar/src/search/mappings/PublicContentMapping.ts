/**
 * OS3: canonical lexical/faceted OpenSearch mapping for public-content-v1.
 *
 * Vector fields are intentionally absent from the active Tier-3 projection.
 * OS2 proved that current production call sites do not perform semantic/ANN
 * retrieval, so paying indexing/storage cost for a dormant knn_vector is not
 * part of the current runtime architecture.
 */

export const PublicContentMapping = {
  settings: {
    index: {
      number_of_shards: 3,
      number_of_replicas: 1,
    },
    analysis: {
      analyzer: {
        content_text_analyzer: {
          type: 'custom',
          tokenizer: 'standard',
          filter: Array.of('lowercase'),
        },
      },
    },
  },
  mappings: {
    dynamic: 'strict',
    properties: {
      stableDocId: { type: 'keyword' },
      canonicalContentId: { type: 'keyword' },

      protocolPresence: { type: 'keyword' },
      sourceKind: { type: 'keyword' },

      ap: {
        properties: {
          objectUri: { type: 'keyword' },
          activityUri: { type: 'keyword' },
        },
      },

      at: {
        properties: {
          uri: { type: 'keyword' },
          cid: { type: 'keyword' },
          did: { type: 'keyword' },
        },
      },

      author: {
        properties: {
          canonicalId: { type: 'keyword' },
          apUri: { type: 'keyword' },
          did: { type: 'keyword' },
          handle: { type: 'keyword' },
          displayName: {
            type: 'text',
            analyzer: 'content_text_analyzer',
            fields: {
              raw: {
                type: 'keyword',
                ignore_above: 256,
              },
            },
          },
        },
      },

      // Searched only. A `text.raw` keyword copy used to sit here: no code read
      // it, it made the index ~29% bigger (measured, 300k posts), and its
      // 32766-character limit let through CJK posts over Lucene's 32766-byte
      // term limit, which OpenSearch then refused.
      text: {
        type: 'text',
        analyzer: 'content_text_analyzer',
      },
      textRaw: {
        type: 'keyword',
        index: false,
        doc_values: false,
      },

      // The text after Unicode NFKC, only where that changes it (full-width letters, styled alphabets,
      // ligatures), so those posts are found by what people type. Never shown.
      searchText: { type: 'text', analyzer: 'content_text_analyzer' },

      // Long-form documents (standard.site): kind, headline, standfirst and
      // the public address of the page. Posts leave these out.
      contentKind: { type: 'keyword' },
      // Display metadata only; not a searchable field or moderation verdict.
      sourceSafety: { type: 'object', enabled: false },
      title: {
        type: 'text',
        analyzer: 'content_text_analyzer',
      },
      summary: {
        type: 'text',
        analyzer: 'content_text_analyzer',
      },
      url: {
        type: 'keyword',
        index: false,
        doc_values: false,
      },
      // Lets a publication's opt-out or deletion remove its documents.
      publicationUri: { type: 'keyword' },

      createdAt: {
        type: 'date',
        format: 'strict_date_optional_time||epoch_millis',
      },
      updatedAt: {
        type: 'date',
        format: 'strict_date_optional_time||epoch_millis',
      },
      indexedAt: {
        type: 'date',
        format: 'strict_date_optional_time||epoch_millis',
      },

      langs: { type: 'keyword' },
      tags: { type: 'keyword' },
      // Written for ATProto posts; without it the strict mapping refused
      // every post with an emoji.
      emojis: { type: 'keyword' },

      replyToStableId: { type: 'keyword' },
      quoteOfStableId: { type: 'keyword' },

      hasMedia: { type: 'boolean' },
      mediaCount: { type: 'integer' },
      // Media sources for the feed; stored, not indexed.
      mediaItems: { type: 'object', enabled: false },

      engagement: {
        properties: {
          likeCount: { type: 'integer' },
          repostCount: { type: 'integer' },
          replyCount: { type: 'integer' },
        },
      },

      ranking: {
        properties: {
          recencyBucket: { type: 'keyword' },
          localAffinityScore: { type: 'float' },
          graphAffinityScore: { type: 'float' },
          qualityScore: { type: 'float' },
        },
      },

      bridge: {
        properties: {
          copies: {
            properties: {
              protocol: { type: 'keyword' },
              uri: { type: 'keyword' },
              cid: { type: 'keyword', index: false },
              likeCount: { type: 'integer', index: false },
              repostCount: { type: 'integer', index: false },
              replyCount: { type: 'integer', index: false },
            },
          },
          originEngagement: {
            properties: {
              likeCount: { type: 'integer', index: false },
              repostCount: { type: 'integer', index: false },
              replyCount: { type: 'integer', index: false },
            },
          },
          standIn: { type: 'boolean' },
          originalUrl: { type: 'keyword', index: false },
        },
      },

      searchableByPost: { type: 'boolean' },
      hashtagOnly: { type: 'boolean' },
      sourceObservedAt: { type: 'date' },
      isDeleted: { type: 'boolean' },
    },
  },
} as const;
