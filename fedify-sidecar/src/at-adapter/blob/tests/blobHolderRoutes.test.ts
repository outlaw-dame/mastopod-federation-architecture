import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { rawBlobCidFromSha256Hex } from "../BlobCid.js";
import { registerBlobHolderAdminRoute, type BlobHolderSource } from "../blobHolderRoutes.js";

const A = "a".repeat(64);
const B = "b".repeat(64);
const held: Record<string, string[]> = {
  [rawBlobCidFromSha256Hex(A)]: ["did:plc:bob", "did:plc:alice"],
  [rawBlobCidFromSha256Hex(B)]: ["did:plc:gone"],
};

function setup(source: BlobHolderSource | null) {
  const app = Fastify();
  registerBlobHolderAdminRoute(app, {
    source: () => source,
    isAuthorized: (request) => request.headers.authorization === "Bearer secret",
  });
  return (sha256: unknown, token = "secret") =>
    app.inject({
      method: "POST",
      url: "/internal/admin/blob-holders",
      headers: { authorization: `Bearer ${token}` },
      payload: { sha256 },
    });
}

describe("POST /internal/admin/blob-holders", () => {
  it("names the accounts that hold each upload, and leaves out files nobody here holds", async () => {
    const webIdOf = vi.fn(async (did: string) => (did === "did:plc:gone" ? null : `https://pod.example/${did.slice(8)}`));
    const ask = setup({ lifecycle: { holders: async (cid) => held[cid] ?? [] }, webIdOf });
    const response = await ask([A, B, "c".repeat(64), A]);
    expect(response.json()).toEqual({ holders: { [A]: ["https://pod.example/alice", "https://pod.example/bob"] } });
    expect(webIdOf).toHaveBeenCalledTimes(3);
  });

  it("refuses a wrong token, bad input, and a process that doesn't know", async () => {
    const ask = setup({ lifecycle: { holders: async () => [] }, webIdOf: async () => null });
    expect((await ask([A], "wrong")).statusCode).toBe(401);
    for (const bad of [undefined, "x", ["x"], [A.toUpperCase()], Array(1001).fill(A)]) {
      expect((await ask(bad)).statusCode).toBe(400);
    }
    expect((await setup(null)([A])).statusCode).toBe(503);
  });
});
