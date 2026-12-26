import { describe, expect, it } from "vitest";
import { sanitizeJsonObject, sanitizeJsonValue } from "./safe-json.js";

describe("sanitizeJsonValue", () => {
  it("keeps an object that appears in more than one place", () => {
    const post = { uri: "at://did:plc:bob/app.bsky.feed.post/3kroot", cid: "bafyroot" };
    expect(sanitizeJsonObject({ reply: { root: post, parent: post } })).toEqual({ reply: { root: post, parent: post } });
    expect(sanitizeJsonValue([post, post])).toEqual([post, post]);
    const tags = ["a", "b"];
    expect(sanitizeJsonValue({ first: tags, second: tags })).toEqual({ first: tags, second: tags });
  });

  it("refuses an object or an array that contains itself", () => {
    const object: Record<string, unknown> = { name: "loop" };
    object["child"] = { back: object };
    expect(() => sanitizeJsonValue(object)).toThrow("Circular JSON payloads are not allowed.");
    const array: unknown[] = [];
    array.push([array]);
    expect(() => sanitizeJsonValue(array)).toThrow("Circular JSON payloads are not allowed.");
  });

  it("still counts every visit to a shared object against the node limit", () => {
    let value: Record<string, unknown> = { leaf: 1 };
    for (let level = 0; level < 10; level += 1) value = { a: value, b: value };
    expect(() => sanitizeJsonValue(value, { maxNodes: 500 })).toThrow("exceeded 500 traversed nodes");
  });
});
