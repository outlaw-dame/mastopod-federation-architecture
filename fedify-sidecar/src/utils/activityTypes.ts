const ACTIVITY_STREAMS = /^(?:as:|https?:\/\/www\.w3\.org\/ns\/activitystreams#)/;

/** Every type an ActivityStreams object states, by its short name, however it is written ("Announce", "as:Announce", a list). */
export function activityTypes(object: Record<string, unknown>): string[] {
  const stated = object["type"] ?? object["@type"];
  return (Array.isArray(stated) ? stated : [stated])
    .filter((type): type is string => typeof type === "string")
    .map((type) => type.replace(ACTIVITY_STREAMS, ""));
}

const MAX_DEPTH = 12;

/**
 * The object with its ActivityStreams names written short, as most servers write them: "as:content" and the full
 * address become "content", "@id" and "@type" lose the @, and {"@value": x} becomes x. The object itself when it is
 * written that way already.
 */
export function shortNames(object: Record<string, unknown>): Record<string, unknown> {
  const long = Object.keys(object).some((key) => key === "@id" || key === "@type" || ACTIVITY_STREAMS.test(key));
  return long ? shorten(object, 0) as Record<string, unknown> : object;
}

function shorten(value: unknown, depth: number): unknown {
  if (!value || typeof value !== "object" || depth > MAX_DEPTH) return value;
  if (Array.isArray(value)) {
    const items = value.map((item) => shorten(item, depth + 1));
    // Expanded JSON-LD has every value in a list.
    return items.length === 1 ? items[0] : items;
  }
  const node = value as Record<string, unknown>;
  if ("@value" in node) return node["@value"];
  if ("@list" in node) return shorten(node["@list"], depth + 1);
  const short: Record<string, unknown> = {};
  for (const [key, held] of Object.entries(node)) {
    if (key === "@context") continue;
    const name = key.replace(ACTIVITY_STREAMS, "").replace(/^@(?=id$|type$)/, "");
    // The short name as the sender wrote it comes first; a second spelling of it is kept beside it.
    const read = shorten(held, depth + 1);
    short[name] = name in short ? [short[name], read].flat() : read;
  }
  return short;
}
