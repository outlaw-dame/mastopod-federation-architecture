import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { request } from "undici";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { releaseUndiciBody } from "./releaseUndiciBody.js";

let server: Server;
let url: string;

beforeAll(async () => {
  // A 404 with a body too big to arrive in one chunk, so the body is still open when released.
  server = createServer((_req, res) => {
    res.writeHead(404, { "content-type": "text/html" });
    res.end("x".repeat(512 * 1024));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

function collectUncaught(): { errors: unknown[]; stop: () => void } {
  const errors: unknown[] = [];
  const listener = (err: unknown) => errors.push(err);
  // Vitest reports uncaught errors itself; record them here instead for the assertion.
  const previous = process.listeners("uncaughtException");
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", listener);
  return {
    errors,
    stop: () => {
      process.removeListener("uncaughtException", listener);
      for (const l of previous) process.on("uncaughtException", l);
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe("releaseUndiciBody", () => {
  it('a bare destroy() of an unread undici body raises the uncaught "AbortError: Request aborted" seen in CI', async () => {
    const watch = collectUncaught();
    try {
      const response = await request(url);
      response.body.destroy();
      await settle();
      expect(watch.errors.map((err) => (err as Error).name)).toContain("AbortError");
    } finally {
      watch.stop();
    }
  });

  it("releases the same body with nothing uncaught", async () => {
    const watch = collectUncaught();
    try {
      const response = await request(url);
      expect(response.statusCode).toBe(404);
      releaseUndiciBody(response.body);
      await settle();
      expect(watch.errors).toEqual([]);
      expect(response.body.destroyed).toBe(true);
    } finally {
      watch.stop();
    }
  });

  it("accepts a missing body", () => {
    expect(() => releaseUndiciBody(undefined)).not.toThrow();
  });
});
