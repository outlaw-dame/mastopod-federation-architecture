/**
 * The language a post says it is in, as both networks write it: the key of ActivityPub's `contentMap`, and an entry
 * of `langs` on ATProto. Only what the author declared; nothing is guessed here.
 */

/** A BCP 47 tag in its usual spelling ("pt-br" is "pt-BR"); null for what is not one, and for "undetermined". */
export function languageTag(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 35) return null;
  try {
    const tag = Intl.getCanonicalLocales(value.trim().replace(/_/gu, "-"))[0] ?? null;
    return !tag || /^(?:und|mul|zxx|mis)(?:-|$)/u.test(tag) ? null : tag;
  } catch {
    return null;
  }
}

/** The language of an ActivityPub object's `content`: with several in its `contentMap`, the one with the same words. */
export function languageOfApObject(object: Record<string, unknown>): string | null {
  const map = object["contentMap"];
  if (!map || typeof map !== "object" || Array.isArray(map)) return null;
  const entries = Object.entries(map);
  const [language] = entries.length === 1
    ? entries[0]!
    : entries.find(([, content]) => typeof content === "string" && content === object["content"]) ?? [];
  return languageTag(language);
}

/** `contentMap` for an object with this content, or nothing when the language isn't known. */
export function apContentMap(language: string | null | undefined, content: string): { contentMap?: Record<string, string> } {
  const tag = languageTag(language);
  return tag ? { contentMap: { [tag]: content } } : {};
}
