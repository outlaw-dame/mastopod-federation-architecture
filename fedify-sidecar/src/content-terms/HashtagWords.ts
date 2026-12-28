/**
 * The words of a hashtag, read from its capitals: "DeathThreat" -> "Death Threat", "FinalFantasy7" ->
 * "Final Fantasy 7", "LGBTQRights" -> "LGBTQ Rights". A tag in one case says nothing of where its words
 * end and stays whole, and so do names such as "iPhone" and "McDonalds".
 */
export function hashtagWords(tag: string): string {
  return tag.replace(/^[#＃]+/u, "").replace(/[_·・\u200c]+/gu, " ")
    .replace(/(?<=\p{Ll}\p{M}*)(?=[\p{Lu}\p{Lt}])(?<!(?:^| )\p{Ll}|(?:^|[ \p{Ll}])Mc)/gu, " ")
    .replace(/(?<=\p{Ll}{3})(?=\p{N})|(?<=\p{N})(?=\p{Lu}\p{Ll})/gu, " ")
    .replace(/(?<=\p{Lu})(?=\p{Lu}\p{Ll}{2,})/gu, " ")
    .replace(/ +/gu, " ").trim();
}

/** A post's text with its hashtags as words. A tag of one word loses only its sign. */
export function spellOutHashtags(text: string): string {
  return text.replace(/(?<![\p{L}\p{M}\p{N}_/&#＃])[#＃]([\p{L}\p{M}\p{N}_·・\u200c]*[\p{L}\p{M}][\p{L}\p{M}\p{N}_·・\u200c]*)/gu, (_, tag: string) => hashtagWords(tag));
}
