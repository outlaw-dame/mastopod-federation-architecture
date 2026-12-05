import { describe, expect, it } from "vitest";
import { cleanText, decodeHtmlEntities, truncateGraphemes } from "../textSanitize.js";

describe("text from other servers and pages", () => {
  it("removes control and bidirectional characters and folds whitespace", () => {
    // U+202E would make "moc.elgoog" render as "google.com".
    expect(cleanText("Sign in at ‮moc.elgoog‬ now\u0007", 100)).toBe("Sign in at moc.elgoog now");
    expect(cleanText("  a\n\tb  ⁦c⁩ ", 100)).toBe("a b c");
    expect(cleanText("line one\r\n\r\n\r\n\r\nline two\u0085", 100, { multiline: true })).toBe("line one\n\nline two");
    expect(cleanText("\u0000 ‏", 100)).toBe("‏");
    expect(cleanText("   ", 100)).toBeUndefined();
    expect(cleanText(42, 100)).toBeUndefined();
  });

  it("normalises to NFC and never cuts inside an emoji or an accented letter", () => {
    expect(cleanText("é", 10)).toBe("é");
    const family = "\u{1F468}‍\u{1F469}‍\u{1F467}";
    expect(truncateGraphemes(`ab${family}cd`, 3)).toBe(`ab${family}`);
    expect(truncateGraphemes("\u{1F600}\u{1F600}", 1)).toBe("\u{1F600}");
  });

  it("decodes decimal and hex references, and bad ones don't throw", () => {
    expect(decodeHtmlEntities("Tom &amp; Jerry&#39;s &#x2014; &lt;b&gt; &#99999999; &#xD800;")).toBe("Tom & Jerry's — <b> � �");
  });
});
