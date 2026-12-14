/**
 * Source-authored display metadata. Not a moderation verdict or viewer policy.
 * Null means the source did not state that field. Keep AT self-labels separate
 * from signed third-party labeler decisions and from AP sensitive flags.
 */
export interface PublicContentSafety {
  sensitive: boolean | null;
  contentWarning: string | null;
  selfLabels: string[] | null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  return value.replace(/[\u0000-\u001F\u007F]/gu, ' ').trim().slice(0, max) || null;
}

export function apContentSafety(value: unknown): PublicContentSafety {
  const object = record(value);
  const sensitive = typeof object?.['sensitive'] === 'boolean' ? object['sensitive'] : null;
  // Note summary is conventionally a content warning; Article summary can
  // be an abstract. Preserve it independently, without guessing that a
  // non-sensitive article's standfirst is a warning.
  const contentWarning = object?.['type'] === 'Note' || sensitive === true
    ? text(object?.['summary'], 2048) : null;
  return { sensitive, contentWarning, selfLabels: null };
}

export function atContentSafety(value: unknown): PublicContentSafety {
  const labels = record(record(value)?.['labels']);
  const values = labels?.['values'];
  if (!Array.isArray(values) || (labels?.['$type'] !== undefined && labels['$type'] !== 'com.atproto.label.defs#selfLabels')) {
    return { sensitive: null, contentWarning: null, selfLabels: null };
  }
  const selfLabels = [...new Set(values.map(entry => text(record(entry)?.['val'], 128))
    .filter((label): label is string => label !== null))].slice(0, 32);
  return { sensitive: null, contentWarning: null, selfLabels };
}
