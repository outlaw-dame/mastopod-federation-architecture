/**
 * What an app is given when someone opens a post that was brought along to a Pod, with the sidecar's own code and the
 * Pod's real answers. Run by prove-old-posts.cjs: open-brought-post.ts <post> ; prints {"brought": [...], "original": ...}.
 */
import { BroughtThreads } from "../../../src/discovery/BroughtThreads.js";
import { OldPostOriginals } from "../../../src/discovery/OldPostOriginals.js";

const post = process.argv[2]!;
const origin = new URL(post).origin;
const ap = {
  async fetch({ url }: { url: string }) {
    const answer = await fetch(url, { headers: { accept: "application/activity+json" }, signal: AbortSignal.timeout(30_000) });
    if (!answer.ok) return { ok: false as const, status: answer.status, reason: "remote-status" };
    return { ok: true as const, body: await answer.json(), finalUrl: answer.url };
  },
};
const brought: string[] = [];
let original: string | null = null;
const problems: unknown[] = [];
const marks: number[] = [];
await new BroughtThreads({
  ap,
  redis: { async set(_key: string, _value: string, _ex: "EX", seconds: number) { marks.push(seconds); return "OK"; } },
  isOurs: (uri) => new URL(uri).origin === origin,
  originals: new OldPostOriginals({ podUrl: process.env["AP_FEDERATION_BACKEND_BASE_URL"] ?? "http://127.0.0.1:3000", ap }),
  bring: async (uri) => { brought.push(uri); return true; },
  readOriginal: (uri) => { original = uri; },
  logger: { warn: (message, meta) => { problems.push({ message, ...meta }); } },
}).open(post);
// The thread is only read again sooner when a part of it could not be read.
console.log(JSON.stringify({ brought, original, complete: marks.length === 1, problems }));
