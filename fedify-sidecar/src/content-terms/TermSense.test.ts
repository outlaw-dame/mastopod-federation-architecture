import { describe, expect, it, vi } from "vitest";
import { ContentTermFilter } from "./ContentTermFilter.js";
import { contextOf, TermSense } from "./TermSense.js";

const filter = new ContentTermFilter({ mode: "report", terms: ["cum", "fem boy"], alwaysReject: [] });
const context = (texts: string[], hashtags: string[] = []) => contextOf({ texts, hashtags }, filter.match({ texts, hashtags })!.term);

describe("contextOf", () => {
  it("gives the model the words and hashtags, without links and names", () => {
    expect(context(["Hi @ann.bsky.social and @bob@example.org, see https://example.org/x\nmagna cum laude #Yes"], ["Yes", "#Graduation"]))
      .toBe("Hi and , see magna cum laude #Yes #Graduation");
    expect(context([""], ["FemBoy"])).toBe("#FemBoy");
  });

  it("reads a long post around the word", () => {
    const text = context([`${"é ".repeat(3000)}a fem-boy here ${"😀".repeat(2000)}`]);
    expect(text).toContain("fem-boy here");
    expect(text.length).toBeLessThanOrEqual(1000);
    // No half of a character at either end.
    expect(() => encodeURIComponent(text)).not.toThrow();
  });
});

describe("the part of a long post the model reads", () => {
  const long = new ContentTermFilter({ mode: "report", terms: ["cock"], alwaysReject: [] });
  it.each([
    ["plain", "cock", "word "], ["with stand-ins", "c0ck", "word "], ["with an at sign", "c@ck", "word "], ["with emphasis", "co**ck**", "word "],
    ["with both", "c0**ck**", "word "], ["after emphasis", "co**ck**", "**word** "], ["after Korean", "c0ck", "안녕하세요 "], ["in styled letters", "𝓬𝓸𝓬𝓴", "𝔀𝓸𝓻𝓭 "],
  ])("holds the word %s", (_how, written, before) => {
    const texts = [`${before.repeat(700)}just before ${written} just after ${"word ".repeat(700)}`];
    const { term } = long.match({ texts }) ?? new ContentTermFilter({ mode: "report", terms: ["cack"], alwaysReject: [] }).match({ texts })!;
    const text = contextOf({ texts }, term);
    expect(text).toContain(`just before ${written} just after`);
    expect(text.length).toBeLessThanOrEqual(1000);
  });
});

describe("TermSense", () => {
  const setup = (reply: (text: string) => unknown) => {
    let now = 0;
    const ask = vi.fn(async ({ texts }: { texts: string[] }) => ({ answers: [reply(texts[0]!)] }));
    const logger = { warn: vi.fn() };
    return { ask, logger, sense: new TermSense({ process: { ask }, logger, now: () => now }), pass: (ms: number) => { now += ms; } };
  };

  it("asks once about the same post", async () => {
    const { sense, ask } = setup((text) => ({ sexual: text === "yes" }));
    expect(await Promise.all([sense.isSexual("yes"), sense.isSexual("yes"), sense.isSexual("no")])).toEqual([true, true, false]);
    expect(await sense.isSexual("yes")).toBe(true);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(ask).toHaveBeenCalledWith({ texts: ["yes"], about: "sense" }, expect.any(Number));
  });

  it("has no answer when the model fails or says something else, leaves it alone for a while and asks again", async () => {
    let reply: unknown = { category: "sports", sure: 1 };
    const { sense, ask, logger, pass } = setup(() => {
      if (reply === "crash") throw new Error("ended with SIGKILL");
      return reply;
    });
    expect(await sense.isSexual("a")).toBeNull();
    expect(await sense.isSexual("a")).toBeNull();
    expect(ask).toHaveBeenCalledTimes(1);
    pass(3 * 60 * 1000);
    reply = "crash";
    expect(await Promise.all(["a", "b", "c"].map((text) => sense.isSexual(text)))).toEqual([null, null, null]);
    expect(logger.warn).toHaveBeenCalledTimes(2);
    pass(3 * 60 * 1000);
    reply = { sexual: false };
    expect(await sense.isSexual("a")).toBe(false);
  });

  it("says why it can't answer, and leaves a model that answers alone", async () => {
    let broken = true;
    const { sense, ask } = setup(() => {
      if (broken) throw new Error("ended with SIGKILL");
      return { sexual: false };
    });
    expect(await Promise.all([sense.problem(), sense.problem()])).toEqual(["ended with SIGKILL", "ended with SIGKILL"]);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(await sense.isSexual("a")).toBeNull();
    broken = false;
    expect(await sense.problem()).toBeNull();
    // Back at once, without the rest that follows a failure.
    expect(await sense.isSexual("a")).toBe(false);
    const asked = ask.mock.calls.length;
    expect(await sense.problem()).toBeNull();
    expect(ask).toHaveBeenCalledTimes(asked);
    broken = true;
    expect(await sense.isSexual("b")).toBeNull();
    expect(await sense.problem()).toBe("ended with SIGKILL");
  });
});
