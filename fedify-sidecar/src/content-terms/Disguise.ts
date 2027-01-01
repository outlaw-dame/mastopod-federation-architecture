/**
 * Undoes the common ways of disguising a word so that a word filter misses it while people still read it:
 *
 *   characters nobody sees inside a word    zero-width spaces and joiners, soft hyphens, word joiners
 *   look-alike letters                      Cyrillic, Greek or Armenian letters, small capitals, boxed and
 *                                           circled letters in place of Latin ones
 *   letters set apart                       "c o c k", "c.o.c.k"
 *
 * Real words of other languages are left alone. Look-alikes of another alphabet are read as Latin only in a word
 * that mixes the two alphabets, or in a text where no word of that alphabet has a letter without a Latin twin: a
 * Russian post has such words, a disguised English one doesn't.
 */

/** Look-alikes that belong to another alphabet, by the Latin letter they pass for (lowercase). */
const OTHER_ALPHABETS: Record<string, string> = {
  a: "аα", b: "вьβ", c: "сϲ", d: "ԁժ", e: "еєε", f: "ϝք", g: "ցԍ", h: "һհн", i: "іι", j: "јϳ", k: "кκқ", l: "ӏ", m: "мϻ",
  n: "ոηп", o: "оοσօө", p: "рρ", q: "ԛգ", r: "гґ", s: "ѕտ", t: "тτ", u: "υսц", v: "ѵν", w: "ԝωաш", x: "хχ", y: "уүγ",
  z: "ζ",
};

/** Letter shapes that stand only for the Latin letter: small capitals, phonetic and struck-through forms. */
const LATIN_SHAPES: Record<string, string> = {
  a: "ᴀɑ", b: "ʙɓƀ", c: "ᴄƈȼ", d: "ᴅɖɗđð", e: "ᴇɇ", f: "ꜰƒ", g: "ɢɡɠǥ", h: "ʜɦħ", i: "ɪıɨ", j: "ᴊɉ", k: "ᴋƙ", l: "ʟłƚɫ",
  m: "ᴍɱ", n: "ɴɲŋ", o: "ᴏøɵ", p: "ᴘƥ", q: "ꞯɋ", r: "ʀɾɍ", s: "ꜱʂ", t: "ᴛƭŧ", u: "ᴜʉ", v: "ᴠʋ", w: "ᴡ", y: "ʏƴɏ", z: "ᴢƶʐ",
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
/** What a word is written with, letters and their stand-ins (a surrogate half belongs to a letter). */
const WRITTEN = /[\p{L}\p{N}@$\p{Cs}]/u;
/** Three or more single letters (or characters that stand in for one) in a row, each set apart from the next by spaces or dots. */
const SET_APART = /(?<![\p{L}\p{N}])[\p{L}\p{N}@$](?:[\s.\-_*·•/|,]{1,3}[\p{L}\p{N}@$](?![\p{L}\p{N}])){2,}/gu;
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

/**
 * The text with disguises undone, one version with separated letters joined and one without; none when there is
 * nothing to undo. `fold` is the caller's own folding of one character (accents, case, compatibility forms).
 */
export function unmask(original: string, fold: (character: string) => string): Unmasked[] {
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
  readTwins(characters);

  const joined: Unmasked = { text: "", at: [] };
  const plain: Unmasked = { text: characters.join(""), at: [] };
  characters.forEach((character, index) => {
    for (let unit = 0; unit < character.length; unit += 1) plain.at.push(at[index]!);
  });
  let from = 0;
  const keep = (start: number, end: number, lettersOnly: boolean) => {
    for (let unit = start; unit < end; unit += 1) {
      const code = plain.text[unit]!;
      if (lettersOnly && !WRITTEN.test(code)) continue;
      joined.text += code;
      joined.at.push(plain.at[unit]!);
    }
  };
  for (const run of plain.text.matchAll(SET_APART)) {
    keep(from, run.index, false);
    keep(run.index, run.index + run[0].length, true);
    from = run.index + run[0].length;
  }
  if (from === 0) return [plain];
  keep(from, plain.text.length, false);
  return [plain, joined];
}

/** Reads look-alikes of other alphabets as Latin where the text is disguised Latin, in place. */
function readTwins(characters: string[]): void {
  const words: Array<{ start: number; end: number; latin: boolean; other: boolean; readable: boolean }> = [];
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
  const genuine = words.some((word) => !word.latin && !word.readable);
  for (const word of words) {
    if (!word.readable || (!word.latin && genuine)) continue;
    for (let index = word.start; index < word.end; index += 1) characters[index] = TWINS.get(characters[index]!) ?? characters[index]!;
  }
}
