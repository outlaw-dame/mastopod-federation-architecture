import { describe, expect, it, vi } from "vitest";
import { KEPT_DIMENSIONS, PostMeanings } from "./PostMeanings.js";

const author = "did:plc:a";
const vectorOf = (text: string) => Array.from({ length: 768 }, (_, i) => Math.sin(i * text.length + 1) / 20);

function setup({ allows = async () => true as boolean | null, answer }: { allows?: (author: string) => Promise<boolean | null>; answer?: unknown } = {}) {
  const store = new Map<string, string>();
  const set = vi.fn(async (key: string, value: string, ..._: unknown[]) => { store.set(key, value); return "OK" as const; });
  const ask = vi.fn(async ({ texts }: { texts: string[] }) => (answer !== undefined ? { answers: answer } : { answers: texts.map((text) => ({ vector: vectorOf(text), category: "sports", sure: text.includes("match") ? 0.9 : 0.4 })) }));
  const logger = { warn: vi.fn(), info: vi.fn() };
  let now = 0;
  const meanings = new PostMeanings({ cache: { get: async (key: string) => store.get(key) ?? null, set } as never, process: { ask: ask as never }, choice: { allows }, now: () => now, logger });
  const settle = () => (meanings as unknown as { work: Promise<void> }).work;
  return { meanings, ask, store, set, logger, settle, later: (ms: number) => { now += ms; } };
}

describe("what posts mean", () => {
  it("is answered from what is kept, and read behind the first answer, once", async () => {
    const { meanings, ask, store, settle } = setup();
    const posts = [{ text: "What a match! https://x.example #WorldCup @me@x.example", author }, { text: "Rain again", author }, { text: "🙂", author }];
    const [first] = await Promise.all([meanings.of(posts), meanings.of(posts)]);
    expect(first).toEqual({ meanings: [null, null, null], complete: false });
    await settle();
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]![0]).toEqual({ texts: ["What a match! WorldCup", "Rain again"], about: "meaning" });
    const again = await meanings.of(posts);
    expect(again.complete).toBe(true);
    expect(again.meanings.map((meaning) => meaning?.category)).toEqual(["sports", null, undefined]);
    // Close to what the model said, in a third of the numbers and a byte each.
    const numbers = new Int8Array(Uint8Array.from(Buffer.from(again.meanings[0]!.numbers, "base64")).buffer);
    const whole = vectorOf("What a match! WorldCup").slice(0, KEPT_DIMENSIONS);
    const dot = (a: ArrayLike<number>, b: ArrayLike<number>) => Array.from(a).reduce((sum, value, i) => sum + value * b[i]!, 0);
    expect(numbers.length).toBe(KEPT_DIMENSIONS);
    expect(dot(numbers, whole) / Math.sqrt(dot(numbers, numbers) * dot(whole, whole))).toBeGreaterThan(0.999);
    // Neither words nor authors are kept.
    expect([...store].flat().join(" ")).not.toMatch(/match|Rain|did:/u);
  });

  it("isn't read where the author or the post says no, or the author can't be asked", async () => {
    const { meanings, ask, set, settle } = setup({ allows: async (who) => (who.endsWith("no") ? false : who.endsWith("gone") ? null : true) });
    const posts = [{ text: "Not for machines", author: "did:plc:no" }, { text: "Whoever this is", author: "did:plc:gone" }, { text: "My drawing #NoAI", author }];
    await meanings.of(posts);
    await settle();
    expect(ask).not.toHaveBeenCalled();
    expect(await meanings.of(posts)).toEqual({ meanings: [null, null, null], complete: true });
    // One who couldn't be asked is asked again soon.
    expect(set.mock.calls.map((call) => call[3])).toEqual([2 * 24 * 60 * 60, 600]);
  });

  it("is left for a while when the model fails or answers something else", async () => {
    const { meanings, ask, logger, settle, later } = setup({ answer: [{ vector: [1, 2] }] });
    const posts = [{ text: "Something to read", author }];
    await meanings.of(posts);
    await settle();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(await meanings.of(posts)).toEqual({ meanings: [null], complete: false });
    await settle();
    expect(ask).toHaveBeenCalledTimes(1);
    later(6 * 60 * 1000);
    await meanings.of(posts);
    await settle();
    expect(ask).toHaveBeenCalledTimes(2);
  });
});
