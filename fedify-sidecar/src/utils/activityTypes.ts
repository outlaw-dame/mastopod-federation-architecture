const ACTIVITY_STREAMS = /^(?:as:|https?:\/\/www\.w3\.org\/ns\/activitystreams#)/;

/** Every type an ActivityStreams object states, by its short name, however it is written ("Announce", "as:Announce", a list). */
export function activityTypes(object: Record<string, unknown>): string[] {
  const stated = object["type"] ?? object["@type"];
  return (Array.isArray(stated) ? stated : [stated])
    .filter((type): type is string => typeof type === "string")
    .map((type) => type.replace(ACTIVITY_STREAMS, ""));
}
