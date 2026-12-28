import { describe, expect, it } from "vitest";
import { hashtagWords, spellOutHashtags } from "./HashtagWords.js";

describe("hashtagWords", () => {
  it.each([
    ["#FinalFantasy", "Final Fantasy"], ["DeathThreat", "Death Threat"], ["killYourself", "kill Yourself"], ["#kill_yourself", "kill yourself"],
    ["FinalFantasy7", "Final Fantasy 7"], ["FF7Remake", "FF7 Remake"], ["COVID19", "COVID19"], ["LGBTQRights", "LGBTQ Rights"], ["NFTs", "NFTs"],
    ["AIArt", "AI Art"], ["NoKingsUSA", "No Kings USA"], ["90sMusic", "90s Music"], ["iPhone", "iPhone"], ["McDonalds", "McDonalds"],
    ["finalfantasy", "finalfantasy"], ["BLACKLIVESMATTER", "BLACKLIVESMATTER"], ["ÉcoleÉtéNoël", "École Été Noël"], ["東京", "東京"], ["", ""],
  ])("%s", (tag, words) => expect(hashtagWords(tag)).toBe(words));

  it("splits words written with combining accents", () => {
    expect(hashtagWords("CaféNoir".normalize("NFD")).normalize("NFC")).toBe("Café Noir");
  });
});

describe("spellOutHashtags", () => {
  it.each([
    ["Yes! #FinalFantasy #ff7, now", "Yes! Final Fantasy ff7, now"],
    ["we are #1 and https://a.example/#TopPart", "we are #1 and https://a.example/#TopPart"],
    ["a#NotATag &#TwoWords; ＃FullWidth", "a#NotATag &#TwoWords; Full Width"],
  ])("%s", (text, read) => expect(spellOutHashtags(text)).toBe(read));

  it("stays quick on a very long tag", () => {
    const started = Date.now();
    spellOutHashtags(`#${"aB".repeat(200_000)} #${"A".repeat(200_000)} ${"#".repeat(200_000)}`);
    expect(Date.now() - started).toBeLessThan(2000);
  });
});
