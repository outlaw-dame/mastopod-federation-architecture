import { Buffer } from "node:buffer";
import type { CanonicalFacet } from "../canonical/CanonicalContent.js";

type AtFacetFeature = Record<string, string>;

export interface AtFacet {
  index: {
    byteStart: number;
    byteEnd: number;
  };
  features: AtFacetFeature[];
}

export function canonicalFacetsToAtFacets(
  text: string,
  facets: readonly CanonicalFacet[],
): AtFacet[] {
  return facets
    .map((facet) => toAtFacet(text, facet))
    .filter((facet): facet is AtFacet => facet !== null);
}

function toAtFacet(text: string, facet: CanonicalFacet): AtFacet | null {
  if (!Number.isInteger(facet.start) || !Number.isInteger(facet.end) || facet.start < 0 || facet.end <= facet.start) {
    return null;
  }

  if (facet.end > text.length) {
    return null;
  }

  const byteStart = Buffer.byteLength(text.slice(0, facet.start), "utf8");
  const byteEnd = Buffer.byteLength(text.slice(0, facet.end), "utf8");

  const feature = facetToFeature(facet, text.slice(facet.start, facet.end));
  if (!feature) {
    return null;
  }

  return {
    index: {
      byteStart,
      byteEnd,
    },
    features: [feature],
  };
}

/** A profile on Bluesky, by the account's DID: how a fediverse post links someone who is only on Bluesky. */
const BLUESKY_PROFILE = /^https:\/\/bsky\.app\/profile\/(did:(?:plc|web):[A-Za-z0-9._:%-]{1,256})$/u;

function facetToFeature(facet: CanonicalFacet, words: string): AtFacetFeature | null {
  switch (facet.type) {
    case "mention":
      if (!facet.target.did) {
        return null;
      }
      return {
        $type: "app.bsky.richtext.facet#mention",
        did: facet.target.did,
      };
    case "tag":
      return {
        $type: "app.bsky.richtext.facet#tag",
        tag: facet.tag,
      };
    case "link": {
      // "@handle" linked to that profile is a mention: the account is told, as by any mention there.
      const did = words.startsWith("@") ? BLUESKY_PROFILE.exec(facet.url)?.[1] : undefined;
      if (did) return { $type: "app.bsky.richtext.facet#mention", did };
      return {
        $type: "app.bsky.richtext.facet#link",
        uri: facet.url,
      };
    }
  }
}
