import { describe, expect, it, vi } from "vitest";
import { blocksChangedToMemory } from "../BlocksChangedToMemory.js";

const config = { enabled: true, url: "http://memory:8794/at/webhook/ingress", secret: "s3" } as any;

describe("blocksChangedToMemory", () => {
  it("names the accounts to Memory with the bridge secret", async () => {
    const fetchImpl = vi.fn(async (_url: any, _init?: any) => new Response("{}"));
    await blocksChangedToMemory(config, fetchImpl as any)!(["https://pod.example/alice"]);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://memory:8794/at/webhook/blocks-changed");
    expect(init.headers["x-bridge-secret"]).toBe("s3");
    expect(JSON.parse(init.body)).toEqual({ accounts: ["https://pod.example/alice"] });
  });

  it("throws when Memory refuses, and is off without Memory", async () => {
    await expect(blocksChangedToMemory(config, (async () => new Response("", { status: 503 })) as any)!(["a"])).rejects.toThrow("503");
    expect(blocksChangedToMemory({ ...config, enabled: false })).toBeNull();
    expect(blocksChangedToMemory({ ...config, url: "http://memory/other" })).toBeNull();
  });
});
