import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createSafeLookup, isPublicAddress, isPublicHttpUrl, parsePublicHttpUrl, safeGet } from "../safeHttp.js";

describe("public addresses only", () => {
  it("refuses every special-purpose range, including the ones the old preview check missed", () => {
    for (const ip of [
      "0.0.0.0", "10.1.2.3", "100.64.0.1", "127.0.0.1", "169.254.169.254", "172.16.0.1", "192.168.1.1",
      "198.18.0.1", "224.0.0.1", "255.255.255.255", "::", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1",
      "64:ff9b::a00:1", "fc00::1", "fd12::1", "fe80::1", "ff02::1", "2001:db8::1",
    ]) {
      expect(isPublicAddress(ip), ip).toBe(false);
    }
    for (const ip of ["93.184.216.34", "1.1.1.1", "2606:4700:4700::1111"]) {
      expect(isPublicAddress(ip), ip).toBe(true);
    }
  });

  it("refuses internal URLs before any request", () => {
    for (const url of [
      "http://0.0.0.0:8080/", "http://127.0.0.1/", "http://[::1]/", "http://[::ffff:127.0.0.1]/",
      "http://169.254.169.254/latest/meta-data/", "http://localhost/", "http://metadata.google.internal/",
      "http://printer.local/", "http://intranet/", "https://user:pass@example.com/", "ftp://example.com/",
      "javascript:alert(1)",
    ]) {
      expect(parsePublicHttpUrl(url), url).toBeNull();
    }
    expect(parsePublicHttpUrl("https://example.com/a")?.toString()).toBe("https://example.com/a");
  });

  it("checks every resolved address at connect time, so a public-looking name pointing inside is refused", async () => {
    const lookup = createSafeLookup(async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.0.0.5", family: 4 }]);
    const error = await new Promise<NodeJS.ErrnoException | null>((resolve) => lookup("rebind.example", { all: true }, (err) => resolve(err)));
    expect(error?.code).toBe("ESSRFBLOCKED");

    const ok = createSafeLookup(async () => [{ address: "93.184.216.34", family: 4 }]);
    const address = await new Promise<unknown>((resolve) => ok("example.com", {}, (_err, addr) => resolve(addr)));
    expect(address).toBe("93.184.216.34");
  });

  it("a URL handed on to be fetched later must resolve to public addresses only", async () => {
    expect(await isPublicHttpUrl("https://cdn.example/img.png", async () => [{ address: "169.254.169.254", family: 4 }])).toBe(false);
    expect(await isPublicHttpUrl("https://cdn.example/img.png", async () => [{ address: "93.184.216.34", family: 4 }])).toBe(true);
    expect(await isPublicHttpUrl("https://cdn.example/img.png", async () => { throw new Error("NXDOMAIN"); })).toBe(false);
    expect(await isPublicHttpUrl("http://10.0.0.1/x.png")).toBe(false);
  });
});

describe("safeGet against a local server (private fetches allowed for the test only)", () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    server = createServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://x");
      const hop = Number(url.searchParams.get("hop") ?? "0");
      if (url.pathname === "/chain" && hop < 5) {
        response.writeHead(302, { location: `/chain?hop=${hop + 1}` }).end();
        return;
      }
      if (url.pathname === "/to-metadata") {
        response.writeHead(302, { location: "http://169.254.169.254/latest/meta-data/" }).end();
        return;
      }
      response.writeHead(200, { "content-type": "text/html" }).end("x".repeat(10_000));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  afterEach(() => {
    delete process.env["ALLOW_PRIVATE_PREVIEW_FETCHES"];
  });

  it("is refused outright without the test switch", async () => {
    expect(await safeGet(`${base}/page`, { timeoutMs: 2000, maxBytes: 100 })).toBeNull();
  });

  it("follows up to three redirects, re-checking each, and caps the body", async () => {
    process.env["ALLOW_PRIVATE_PREVIEW_FETCHES"] = "1";
    const followed = await safeGet(`${base}/chain?hop=2`, { timeoutMs: 2000, maxBytes: 100 });
    expect(followed?.url.toString()).toBe(`${base}/chain?hop=5`);
    expect(followed?.body.length).toBe(100);
    expect(followed?.truncated).toBe(true);
    expect(await safeGet(`${base}/chain?hop=0`, { timeoutMs: 2000, maxBytes: 100 })).toBeNull();
  });

  it("asks allowHop before each hop, and its time doesn't count against the fetch budget", async () => {
    process.env["ALLOW_PRIVATE_PREVIEW_FETCHES"] = "1";
    const asked: string[] = [];
    const slowButClean = async (url: URL) => {
      asked.push(url.toString());
      await new Promise((resolve) => setTimeout(resolve, 300));
      return true;
    };
    const fetched = await safeGet(`${base}/chain?hop=3`, { timeoutMs: 250, maxBytes: 100, allowHop: slowButClean });
    expect(fetched?.statusCode).toBe(200);
    expect(asked).toEqual([`${base}/chain?hop=3`, `${base}/chain?hop=4`, `${base}/chain?hop=5`]);

    const refused = await safeGet(`${base}/chain?hop=3`, {
      timeoutMs: 2000,
      maxBytes: 100,
      allowHop: async (url) => !url.toString().endsWith("hop=4"),
    });
    expect(refused).toBeNull();
  });
});
