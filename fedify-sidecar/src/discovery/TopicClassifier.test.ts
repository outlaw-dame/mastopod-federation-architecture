import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error A plain module of the topic model's own package.
import { classifier } from "../../topic-model/classifier.mjs";
import { CATEGORIES } from "./Categories.js";

const read = (file: string) => JSON.parse(readFileSync(new URL(`../../topic-model/${file}`, import.meta.url), "utf8"));

describe("the topic model's classifier", () => {
  it.each(["classifier.json", "picture-classifier.json"])("knows exactly the categories Explore has (%s), and its model is pinned", (file) => {
    const { categories, dims } = read(file);
    expect([...categories].sort()).toEqual([...CATEGORIES].sort());
    const { category, sure } = classifier(read(file))(new Float32Array(dims).fill(1 / Math.sqrt(dims)));
    expect(CATEGORIES).toContain(category);
    expect(sure).toBeGreaterThan(1 / CATEGORIES.length);
    expect(read("model.json").revision).toMatch(/^[0-9a-f]{40}$/);
  });

  it("answers with the highest row, as a share of all", () => {
    const weights = Buffer.alloc(12);
    [2, 0, 0, 0, 2, 1].forEach((value, i) => weights.writeInt16LE(value, i * 2));
    const classify = classifier({ categories: ["a", "b"], dims: 2, scale: 0.5, weights: weights.toString("base64") });
    // a: 1 · 1 = 1; b: 0 · 1 + 1 · 0 + 0.5 = 0.5
    expect(classify([1, 0])).toEqual({ category: "a", sure: expect.closeTo(1 / (1 + Math.exp(-0.5)), 6) });
    expect(classify([0, 1]).category).toBe("b");
    expect(() => classify([1])).toThrow("Expected 2 numbers");
  });
});
