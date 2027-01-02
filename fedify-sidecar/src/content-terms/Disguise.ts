/**
 * Undoes the common ways of disguising a word so that a word filter misses it while people still read it:
 *
 *   characters nobody sees inside a word    zero-width spaces and joiners, soft hyphens, word joiners
 *   look-alike letters                      Cyrillic, Greek or Armenian letters, small capitals, boxed and
 *                                           circled letters in place of Latin ones
 *   letters set apart                       "c o c k", "c.o.c.k"
 *
 * Real words of other languages are left alone. Look-alikes of another alphabet are read as Latin only in a word
 * that mixes the two alphabets, or in a text that also has Latin words and where no word of that alphabet has a
 * letter without a Latin twin: a Russian post has such words or nothing Latin, a disguised English one is the other
 * way round. Letters that some Latin alphabet uses (ø, ł, ı, đ) are never read as another: "høre" is Danish.
 */

/** Look-alikes that belong to another alphabet, by the Latin letter they pass for (lowercase). */
const OTHER_ALPHABETS: Record<string, string> = {
  a: "аα", b: "вьβ", c: "сϲ", d: "ԁժ", e: "еєε", f: "ϝք", g: "ցԍ", h: "һհн", i: "іι", j: "јϳ", k: "кκқ", l: "ӏ", m: "мϻ",
  n: "ոηп", o: "оοσօө", p: "рρ", q: "ԛգ", r: "гґ", s: "ѕտ", t: "тτ", u: "υսц", v: "ѵν", w: "ԝωաш", x: "хχ", y: "уүγ",
  z: "ζ",
};

/** Letter shapes that no everyday alphabet uses, so they stand only for the Latin letter: small capitals, phonetic forms. */
const LATIN_SHAPES: Record<string, string> = {
  a: "ᴀɑ", b: "ʙƀ", c: "ᴄȼ", d: "ᴅ", e: "ᴇɇ", f: "ꜰƒ", g: "ɢɡ", h: "ʜɦ", i: "ɪ", j: "ᴊ", k: "ᴋ", l: "ʟɫ",
  m: "ᴍɱ", n: "ɴ", o: "ᴏ", p: "ᴘ", q: "ꞯ", r: "ʀɾ", s: "ꜱʂ", t: "ᴛ", u: "ᴜ", v: "ᴠ", w: "ᴡ", y: "ʏ", z: "ᴢʐ",
};

function byCharacter(table: Record<string, string>): Map<string, string> {
  const map = new Map<string, string>();
  for (const [latin, twins] of Object.entries(table)) for (const twin of twins) if (!map.has(twin)) map.set(twin, latin);
  return map;
}

const TWINS = byCharacter(OTHER_ALPHABETS);
const SHAPES = byCharacter(LATIN_SHAPES);
// Boxed and circled white-on-black capitals, which compatibility folding leaves as they are.
for (const start of [0x1f150, 0x1f170]) {
  for (let index = 0; index < 26; index += 1) SHAPES.set(String.fromCodePoint(start + index), String.fromCharCode(97 + index));
}

const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cf}]/u;
const OTHER_LETTER = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Georgian}]/u;
const LATIN_LETTER = /[a-z]/;
const LETTER = /[\p{L}\p{N}]/u;
/** Two Latin letters in a row, and what has them in any language: addresses, mentions and hashtags. */
const LATIN_WORD = /[a-z]{2}/i;
const NAMES = /(?:\b[a-z][a-z\d+.-]{1,20}:\/\/|[@#])\S+/giu;
/** Single letters that are words of their own beside others. */
const OWN_WORD = /^[aiu]$/;
/** What a word is written with, letters and their stand-ins (a surrogate half belongs to a letter). */
const WRITTEN = /[\p{L}\p{N}@$\p{Cs}]/u;
/** Three or more single letters (or characters that stand in for one) in a row, each set apart from the next by spaces or dots. */
const SET_APART = /(?<![\p{L}\p{N}])[\p{L}\p{N}@$](?:[\s.\-_*·•/|,]{1,8}[\p{L}\p{N}@$](?![\p{L}\p{N}])){2,}/gu;
/** Disguises are undone in this much of a text, well past any post; the words themselves are looked for in all of it. */
const MAX_UNMASKED = 200_000;
/** Nothing below can apply to a text without one of these. */
const MAY_BE_DISGUISED = new RegExp(
  `[\\p{Default_Ignorable_Code_Point}\\p{Cf}\\p{Script=Cyrillic}\\p{Script=Greek}\\p{Script=Armenian}\\p{Script=Georgian}${[...SHAPES.keys()].join("")}]|${SET_APART.source}`,
  "u",
);

export interface Unmasked {
  text: string;
  /** For each UTF-16 unit of `text`, where it stood in the original. */
  at: number[];
}

/** Whether digits in a word can stand for letters: it has two real ones ("b00bs"), unlike a name or measure ("A55", "5.5"). */
export const hasLettersEnough = (word: string): boolean => /[\p{L}@$].*[\p{L}@$]/su.test(word);

/** Whether look-alike words of another alphabet in this text are Latin in disguise. */
function disguisesLatin(text: string, fold: (character: string) => string): boolean {
  if (!LATIN_WORD.test(text.replace(NAMES, " "))) return false;
  const characters = [...text].filter((character) => !UNSEEN.test(character)).flatMap((character) => [...fold(character)]);
  return !wordsOfOtherAlphabets(characters).some((word) => !word.latin && !word.readable);
}

/**
 * The text with disguises undone, in every way it may be read: with only the unseen characters gone, with look-alikes
 * read as Latin, and with separated letters joined. None when there is nothing to undo. `fold` is the caller's own
 * folding of one character (accents, case, compatibility forms); `context` is the post a hashtag or other part is from.
 */
export function unmask(whole: string, fold: (character: string) => string, context: string = whole): Unmasked[] {
  const original = whole.slice(0, MAX_UNMASKED);
  if (!MAY_BE_DISGUISED.test(original)) return [];
  const characters: string[] = [];
  const at: number[] = [];
  let position = 0;
  for (const character of original) {
    if (!UNSEEN.test(character)) {
      for (const folded of SHAPES.get(character) ?? fold(character)) {
        characters.push(SHAPES.get(folded) ?? folded);
        at.push(position);
      }
    }
    position += character.length;
  }
  const version = (from: readonly string[]): Unmasked => ({
    text: from.join(""),
    at: from.flatMap((character, index) => Array.from({ length: character.length }, () => at[index]!)),
  });
  const words = wordsOfOtherAlphabets(characters);
  const asWritten = version(characters);
  const read = words.length > 0 && readTwins(characters, words, disguisesLatin(context.slice(0, MAX_UNMASKED), fold));
  const versions = read ? [asWritten, version(characters)] : [asWritten];
  return versions.flatMap((plain) => [plain, ...joinedLetters(plain)]);
}

/** The text with letters that were set apart joined; "what a c o c k" also with the "a" left as a word of its own. */
function joinedLetters(plain: Unmasked): Unmasked[] {
  const runs = [...plain.text.matchAll(SET_APART)].filter((run) => hasLettersEnough(run[0]));
  if (runs.length === 0) return [];
  const join = (ownWords: RegExp | null): Unmasked => {
    const joined: Unmasked = { text: "", at: [] };
    const keep = (start: number, end: number) => {
      joined.text += plain.text.slice(start, end);
      for (let unit = start; unit < end; unit += 1) joined.at.push(plain.at[unit]!);
    };
    let from = 0;
    for (const run of runs) {
      keep(from, run.index);
      from = run.index + run[0].length;
      const first = ownWords?.test(run[0][0]!) ? run.index + 1 : run.index;
      const last = ownWords?.test(run[0].at(-1)!) ? from - 1 : from;
      // A word of its own keeps what sets it apart.
      if (first > run.index) keep(run.index, first + 1);
      for (let unit = first; unit < last; unit += 1) if (WRITTEN.test(plain.text[unit]!)) keep(unit, unit + 1);
      if (last < from) keep(last - 1, from);
    }
    keep(from, plain.text.length);
    return joined;
  };
  return runs.some((run) => OWN_WORD.test(run[0][0]!) || OWN_WORD.test(run[0].at(-1)!)) ? [join(null), join(OWN_WORD)] : [join(null)];
}

interface OtherWord { start: number; end: number; latin: boolean; other: boolean; readable: boolean }

function wordsOfOtherAlphabets(characters: readonly string[]): OtherWord[] {
  const words: OtherWord[] = [];
  for (let index = 0; index < characters.length; index += 1) {
    if (!LETTER.test(characters[index]!)) continue;
    const word = { start: index, end: index, latin: false, other: false, readable: true };
    for (; index < characters.length && LETTER.test(characters[index]!); index += 1) {
      const character = characters[index]!;
      if (LATIN_LETTER.test(character)) word.latin = true;
      else if (OTHER_LETTER.test(character)) {
        word.other = true;
        if (!TWINS.has(character)) word.readable = false;
      }
    }
    word.end = index;
    if (word.other) words.push(word);
  }
  return words;
}

/** Reads look-alikes as Latin, in place: in words that mix alphabets, and in whole words where the text is Latin. */
function readTwins(characters: string[], words: readonly OtherWord[], latinText: boolean): boolean {
  let read = false;
  for (const word of words) {
    if (!word.readable || (!word.latin && !latinText)) continue;
    read = true;
    for (let index = word.start; index < word.end; index += 1) characters[index] = TWINS.get(characters[index]!) ?? characters[index]!;
  }
  return read;
}
