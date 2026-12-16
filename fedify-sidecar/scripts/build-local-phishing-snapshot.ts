import { createHash, randomUUID } from "node:crypto";
import { open, rename, unlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { isAbsolute } from "node:path";
import { localPhishingUrlHash } from "../src/safety/linkSafety.js";

// Offline only. A trusted operator supplies a verified upstream active URL
// list and its actual publication time; downloading and authenticating
// upstream data is deliberately outside this command.
const [input, output, expectedSha256, publication] = process.argv.slice(2);
if (!input || !output || !isAbsolute(input) || !isAbsolute(output) || input === output || !expectedSha256 || !/^[a-f0-9]{64}$/u.test(expectedSha256) || !publication)
  throw Error("Usage: build-local-phishing-snapshot <input> <output> <sha256> <publication ISO UTC>");
const createdAt = Date.parse(publication);
const expiresAt = createdAt + 24 * 60 * 60_000;
if (!Number.isSafeInteger(createdAt) || new Date(createdAt).toISOString() !== publication ||
    createdAt > Date.now() || expiresAt <= Date.now()) throw Error("Invalid or stale source publication time");
const maxInput = 32 * 1024 * 1024;
const file = await open(input, constants.O_RDONLY | constants.O_NONBLOCK);
let bytes: Buffer;
try {
  const stat = await file.stat();
  if (!stat.isFile() || stat.size <= 0 || stat.size > maxInput) throw Error("Invalid input size");
  const bounded = Buffer.alloc(stat.size + 1);
  let offset = 0;
  while (offset < bounded.length) {
    const { bytesRead } = await file.read(bounded, offset, bounded.length - offset, offset);
    if (bytesRead === 0) break;
    offset += bytesRead;
  }
  if (offset !== stat.size) throw Error("Source size changed during read");
  bytes = bounded.subarray(0, offset);
} finally { await file.close(); }
if (createHash("sha256").update(bytes).digest("hex") !== expectedSha256) throw Error("Source checksum mismatch");
const hashes = new Set<string>();
for (const line of new TextDecoder("utf-8", { fatal: true }).decode(bytes).split(/\r?\n/u)) {
  const value = line.trim();
  if (!value || value.startsWith("#")) continue;
  const hash = localPhishingUrlHash(value);
  if (!hash) throw Error("Source contains unsupported URL");
  hashes.add(hash);
  if (hashes.size > 100_000) throw Error("Snapshot capacity exceeded; do not silently truncate");
}
if (!hashes.size) throw Error("No valid active URLs");
const snapshot = JSON.stringify({version: 1, source: "Phishing.Database", createdAt, expiresAt,
  hashes: [...hashes].sort()});
if (Buffer.byteLength(snapshot) > 8 * 1024 * 1024) throw Error("Snapshot exceeds byte bound");
if (expiresAt <= Date.now()) throw Error("Source expired during compilation");
const temporary = output + "." + randomUUID() + ".tmp";
try {
  await writeFile(temporary, snapshot, {flag: "wx", mode: 0o600});
  await rename(temporary, output);
} finally { await unlink(temporary).catch(() => undefined); }
console.log(JSON.stringify({source: "Phishing.Database", entries: hashes.size, createdAt, expiresAt, sourceSha256: expectedSha256}));
