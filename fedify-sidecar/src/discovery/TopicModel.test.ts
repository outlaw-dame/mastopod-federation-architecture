import { describe, expect, it, vi } from "vitest";
import type { TopicProcess } from "./ModelProcess.js";
import { TopicModel, wordsOf } from "./TopicModel.js";

const LONG = "a long enough post about something or other";

function setup(answer: (text: string, picture?: string) => { category: string; sure: number } | "silent" | "crash", options = {}) {
  const store = new Map<string, string>();
  const cache = { get: async (key: string) => store.get(key) ?? null, set: async (key: string, value: string) => store.set(key, value) };
  const children: { stop: ReturnType<typeof vi.fn>; batches: string[][] }[] = [];
  let now = 0;
  const start = (): TopicProcess => {
    let onMessage: (message: unknown) => void = () => undefined;
    let onEnd: (reason: string) => void = () => undefined;
    const child = { stop: vi.fn(), batches: [] as string[][] };
    children.push(child);
    return {
      send: ({ id, texts, picture }) => {
        child.batches.push(picture ? [...texts, picture] : texts);
        const answers = texts.map((text) => answer(text, picture));
        if (answers.includes("silent")) return;
        queueMicrotask(() => (answers.includes("crash") ? onEnd("ended with SIGKILL") : onMessage({ id, answers, cpuMs: 80, memoryMb: 500 })));
      },
      onMessage: (listener) => { onMessage = listener; },
      onEnd: (listener) => { onEnd = listener; },
      stop: child.stop,
    };
  };
  const logger = { info: vi.fn(), warn: vi.fn() };
  const model = new TopicModel({ cache, start, logger, now: () => now, ...options });
  return { model, children, logger, pass: (ms: number) => { now += ms; } };
}

describe("TopicModel", () => {
  it("sorts each post once, and keeps what it is unsure of as unsorted", async () => {
    const { model, children, logger } = setup((text) => ({ category: "sports", sure: text.includes("unsure") ? 0.5 : 0.9 }));
    const items = [{ key: "a", text: LONG }, { key: "b", text: `${LONG}, unsure` }, { key: "c", text: "Too short" }];
    // Two lists at once ask once.
    expect(await Promise.all([model.sort(items), model.sort(items)])).toEqual([["sports", null, null], ["sports", null, null]]);
    expect(await model.sort(items)).toEqual(["sports", null, null]);
    expect(await model.known(["a", "b", "z"])).toEqual(["sports", null, null]);
    expect(children.map((child) => child.batches)).toEqual([[[LONG, `${LONG}, unsure`]]]);
    expect(logger.info).toHaveBeenCalledWith("discovery: posts sorted by topic", expect.objectContaining({ posts: 2, named: 1, cpuMs: 80, memoryMb: 500 }));
  });

  it("never takes a category it doesn't know", async () => {
    const { model } = setup(() => ({ category: "gossip", sure: 1 }));
    expect(await model.sort([{ key: "a", text: LONG }])).toEqual([null]);
  });

  it("ends the process when there is nothing left to sort, and starts it again", async () => {
    const { model, children } = setup(() => ({ category: "music", sure: 1 }), { idleMs: 5 });
    await model.sort([{ key: "a", text: LONG }]);
    await vi.waitFor(() => expect(children[0]!.stop).toHaveBeenCalled());
    expect(await model.sort([{ key: "b", text: LONG }])).toEqual(["music"]);
    expect(children).toHaveLength(2);
  });

  it.each(["silent", "crash"] as const)("leaves posts unsorted when the process is %s, and tries again only after a rest", async (fault) => {
    let answer: "silent" | "crash" | { category: string; sure: number } = fault;
    const { model, children, logger, pass } = setup(() => answer, { answerMs: 5 });
    expect(await model.sort([{ key: "a", text: LONG }])).toEqual([null]);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    answer = { category: "tech", sure: 1 };
    expect(await model.sort([{ key: "a", text: LONG }])).toEqual([null]);
    expect(children).toHaveLength(1);
    pass(16 * 60 * 1000);
    expect(await model.sort([{ key: "a", text: LONG }])).toEqual(["tech"]);
  });

  it("starts the process once when several lists were waiting for one that fails", async () => {
    const { model, children, logger } = setup(() => "crash");
    const lists = ["a", "b", "c"].map((key) => model.sort([{ key, text: LONG }]));
    expect(await Promise.all(lists)).toEqual([[null], [null], [null]]);
    expect(children).toHaveLength(1);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });

  describe("with pictures", () => {
    const PICTURE = { url: "https://example.org/a.jpg", description: "" };
    const file = Buffer.from("a picture");
    const items = [
      { key: "few", text: "So good! https://example.org/x", picture: PICTURE },
      { key: "told", text: "a goal in the last minute", picture: PICTURE },
      { key: "many", text: "words enough to know that there is nothing more to learn from the picture", picture: PICTURE },
      { key: "bare", text: "So good!" },
    ];
    const seeing = (text: string, picture?: string) =>
      ({ category: picture ? "nature" : "sports", sure: picture || text.includes("goal") ? 0.9 : 0.4 });

    it("reads the picture only of a post with few words that they didn't place, and once", async () => {
      const getPicture = vi.fn(async () => file);
      const { model, children, logger } = setup(seeing, { pictures: "on", getPicture });
      expect(await model.sort(items)).toEqual(["nature", "sports", null, null]);
      expect(await model.sort(items)).toEqual(["nature", "sports", null, null]);
      expect(await model.known(["few", "told", "many"])).toEqual(["nature", "sports", null]);
      expect(getPicture).toHaveBeenCalledTimes(1);
      expect(children[0]!.batches.at(-1)).toEqual(["So good!", file.toString("base64")]);
      expect(logger.info).toHaveBeenCalledWith("discovery: posts sorted by picture", expect.objectContaining({ posts: 1, named: 1, cpuMs: 80 }));
    });

    it("only measures when asked to, and shows nothing of it", async () => {
      const { model, logger } = setup(seeing, { pictures: "measure", getPicture: async () => file });
      expect(await model.sort(items)).toEqual([null, "sports", null, null]);
      expect(await model.known(["few"])).toEqual([null]);
      expect(logger.info).toHaveBeenCalledWith("discovery: posts sorted by picture", expect.objectContaining({ posts: 1, named: 1 }));
    });

    it("counts the author's description as words, and asks again for a picture it couldn't get", async () => {
      const getPicture = vi.fn(async (): Promise<Buffer | null> => null);
      const { model, children } = setup(seeing, { pictures: "on", getPicture });
      const described = { key: "described", text: "So good!", picture: { ...PICTURE, description: "A long description of everything that is there to see" } };
      expect(await model.sort([items[0]!, described])).toEqual([null, null]);
      expect(getPicture).toHaveBeenCalledTimes(1);
      getPicture.mockResolvedValue(file);
      expect(await model.sort([items[0]!])).toEqual(["nature"]);
      expect(children).toHaveLength(1);
    });
  });

  it("reads the words alone", () => {
    expect(wordsOf("Look @someone@example.org  at this lovely old machine #tractor https://example.org/x")).toBe("Look at this lovely old machine");
    expect(wordsOf("#one #two https://example.org/a-long-address-with-letters")).toBeNull();
  });
});
