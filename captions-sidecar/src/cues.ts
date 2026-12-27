/**
 * Turns timed words into captions a person can read, and captions into a WebVTT file.
 *
 * A cue holds at most two lines, stays up long enough to read, and ends where the speaker pauses or ends a sentence.
 */
export interface Word {
  text: string;
  start: number;
  end: number;
  /** Chinese and Japanese run on without spaces between words. */
  joined?: boolean;
}
export interface Cue {
  start: number;
  end: number;
  text: string;
}

const LINE = 42;
/** Chinese, Japanese and Korean characters take about twice the width. */
const WIDE = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uff60]/gu;
const MAX_WIDTH = LINE * 2;
const MAX_SECONDS = 7;
const MIN_SECONDS = 1;
const PAUSE_SECONDS = 0.7;
const SENTENCE_END = /[.!?…。！？؟।](?:["'”’»)\]」』]*)$/u;
const CLAUSE_END = /[,;:、，；：،](?:["'”’»)\]」』]*)$/u;

export const widthOf = (text: string): number => [...text].length + (text.match(WIDE)?.length ?? 0);
const add = (text: string, word: Word): string => (text === '' ? word.text : word.joined ? text + word.text : `${text} ${word.text}`);

/** Two lines of about the same length, broken at a space (or anywhere in a script without spaces). */
export function inLines(text: string): string {
  if (widthOf(text) <= LINE) return text;
  const units = text.includes(' ') ? text.split(' ') : [...text];
  const glue = text.includes(' ') ? ' ' : '';
  let best = text;
  let least = Infinity;
  for (let at = 1; at < units.length; at += 1) {
    const [first, second] = [units.slice(0, at).join(glue), units.slice(at).join(glue)];
    const longest = Math.max(widthOf(first), widthOf(second));
    if (longest < least) [best, least] = [`${first}\n${second}`, longest];
  }
  return best;
}

export function cuesFrom(words: readonly Word[]): Cue[] {
  const groups: Word[][] = [];
  let group: Word[] = [];
  let text = '';
  const close = () => {
    if (group.length > 0) groups.push(group);
    group = [];
    text = '';
  };
  for (const word of words) {
    if (word.text.trim() === '') continue;
    const last = group[group.length - 1];
    if (last && group[0]) {
      const tooLong = widthOf(add(text, word)) > MAX_WIDTH || word.end - group[0].start > MAX_SECONDS;
      if (tooLong || word.start - last.end > PAUSE_SECONDS) close();
    }
    group.push(word);
    text = add(text, word);
    const wide = widthOf(text);
    if ((SENTENCE_END.test(word.text) && wide >= 12) || (CLAUSE_END.test(word.text) && wide >= LINE + 14)) close();
  }
  close();

  return groups.map((entry, index) => {
    const start = entry[0]!.start;
    const next = groups[index + 1]?.[0]?.start ?? Infinity;
    // Long enough to read, never over the next one.
    const end = Math.min(Math.max(entry[entry.length - 1]!.end + 0.2, start + MIN_SECONDS), next);
    return { start, end, text: inLines(entry.reduce(add, '')) };
  });
}

function clock(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const two = (value: number) => String(value).padStart(2, '0');
  return `${two(Math.floor(ms / 3_600_000))}:${two(Math.floor(ms / 60_000) % 60)}:${two(Math.floor(ms / 1000) % 60)}.${String(ms % 1000).padStart(3, '0')}`;
}

const escaped = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function toWebVtt(cues: readonly Cue[]): string {
  return `WEBVTT\n${cues.map((cue) => `\n${clock(cue.start)} --> ${clock(cue.end)}\n${escaped(cue.text)}\n`).join('')}`;
}
