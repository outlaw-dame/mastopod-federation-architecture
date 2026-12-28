import { Buffer } from 'node:buffer';
import { DefaultFacetBuilder } from '../projection/serializers/FacetBuilder.js';
import type { CanonicalPost } from '../projection/AtProjectionPolicy.js';

interface Facet {
  index: { byteStart: number; byteEnd: number };
  features: Array<Record<string, string>>;
}

const MAX_MENTIONS = 10;
const LINK = /https?:\/\/[^\s<>"]{1,2000}/giu;
/** "@name.example", but not the first half of a fediverse address ("@name.example@server"). */
const MENTION = /(?<=^|[\s([])@((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9])(?![@\w-])/giu;

function linkEnd(link: string): string {
  let out = link.replace(/[.,;:!?'’”]+$/u, '');
  if (out.endsWith(')') && !out.includes('(')) out = out.slice(0, -1);
  return out;
}

/**
 * The links, hashtags and mentions in a list's or starter pack's description, as its `descriptionFacets`: without
 * them Bluesky shows the text but nothing in it can be opened. A handle nobody has stays plain text.
 */
export async function descriptionFacets(text: string, resolveHandle?: (handle: string) => Promise<string | null>): Promise<Facet[]> {
  const facet = (start: number, words: string, feature: Record<string, string>): Facet => {
    const byteStart = Buffer.byteLength(text.slice(0, start));
    return { index: { byteStart, byteEnd: byteStart + Buffer.byteLength(words) }, features: [feature] };
  };
  const facets: Facet[] = [];
  for (const match of text.matchAll(LINK)) {
    const uri = linkEnd(match[0]);
    if (URL.canParse(uri)) facets.push(facet(match.index, uri, { $type: 'app.bsky.richtext.facet#link', uri }));
  }
  if (resolveHandle) {
    for (const match of [...text.matchAll(MENTION)].slice(0, MAX_MENTIONS)) {
      const did = await resolveHandle(match[1]!.toLowerCase()).catch(() => null);
      if (did) facets.push(facet(match.index, match[0], { $type: 'app.bsky.richtext.facet#mention', did }));
    }
  }
  const tags = (await new DefaultFacetBuilder().build({ bodyPlaintext: text } as CanonicalPost)) as Facet[];
  // "#part" at the end of an address is part of the address.
  const taken = [...facets];
  facets.push(...tags.filter((tag) => !taken.some((f) => tag.index.byteStart < f.index.byteEnd && f.index.byteStart < tag.index.byteEnd)));
  return facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
}
