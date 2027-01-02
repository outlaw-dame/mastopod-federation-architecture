import { createHash, createPublicKey, randomUUID, verify } from "node:crypto";
import { open, rename, unlink } from "node:fs/promises";
import { constants } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { localPhishingUrlHash } from "../src/safety/linkSafety.js";

const DAY = 24 * 60 * 60_000;
const MAX_OUTPUT = 8 * 1024 * 1024;
const MAX_ENTRIES = 100_000;
const SOURCE = "Phishing.Database";
const [input, output, arg, last, ...rest] = process.argv.slice(2);
if (!input || !output || !isAbsolute(input) || !isAbsolute(output) || input === output || !arg || !last)
  throw Error("Usage: build-local-phishing-snapshot <input> <output> <sha256> <publication ISO UTC> OR <input> <output> --attested|--verify-attested <manifest> <trusted public key>");

async function boundedRead(path: string, maximum: number): Promise<Buffer> {
  if (!isAbsolute(path)) throw Error("Absolute regular-file path required");
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > maximum) throw Error("Invalid file size");
    const bounded = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bounded.length) {
      const { bytesRead } = await file.read(bounded, offset, bounded.length - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw Error("File size changed during read");
    return bounded.subarray(0, offset);
  } finally { await file.close(); }
}
const parse = (bytes: Buffer): unknown => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
const object = (v: unknown): Record<string, unknown> => {
  if (!v || typeof v !== "object" || Array.isArray(v)) throw Error("Invalid publication object");
  return v as Record<string, unknown>;
};
const verifyOnly = arg === "--verify-attested";
const attested = arg === "--attested" || verifyOnly;
let expectedSha256 = arg, publication = last;
let attestationSha256: string | undefined, operatorKeySha256: string | undefined;
if (attested) {
  const keyFile = rest[0];
  if (!keyFile || rest.length !== 1 || last === output || keyFile === output) throw Error("Attestation and trusted public key required");
  const manifestBytes = await boundedRead(last, 4096);
  const m = object(parse(manifestBytes));
  const sha = m["sha256"], stamp = m["publication"], sig = m["signature"];
  if (Object.keys(m).sort().join(",") !== "publication,sha256,signature,source,version" ||
      m["version"] !== 1 || m["source"] !== SOURCE || typeof sha !== "string" ||
      typeof stamp !== "string" || typeof sig !== "string" || !/^[A-Za-z0-9+/]{86}==$/u.test(sig))
    throw Error("Invalid operator attestation");
  const signature = Buffer.from(sig, "base64");
  if (signature.length !== 64 || signature.toString("base64") !== sig) throw Error("Invalid attestation signature");
  const keyBytes = await boundedRead(keyFile, 4096);
  if (!keyBytes.toString("utf8").startsWith("-----BEGIN PUBLIC KEY-----\n")) throw Error("Public verification key required");
  const key = createPublicKey(keyBytes);
  if (key.asymmetricKeyType !== "ed25519" ||
      !verify(null, Buffer.from(JSON.stringify(["papel-phishing-publication-v1", SOURCE, stamp, sha])), key, signature))
    throw Error("Operator attestation verification failed");
  expectedSha256 = sha;
  publication = stamp;
  attestationSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  operatorKeySha256 = createHash("sha256").update(key.export({type:"spki",format:"der"})).digest("hex");
} else if (rest.length !== 0) throw Error("Unexpected argument");
if (!/^[a-f0-9]{64}$/u.test(expectedSha256)) throw Error("Invalid source checksum");
const createdAt = Date.parse(publication);
const expiresAt = createdAt + DAY;
if (!Number.isSafeInteger(createdAt) || new Date(createdAt).toISOString() !== publication ||
    createdAt > Date.now() || expiresAt <= Date.now()) throw Error("Invalid or stale source publication time");

const bytes = await boundedRead(input, 32 * 1024 * 1024);
if (createHash("sha256").update(bytes).digest("hex") !== expectedSha256) throw Error("Source checksum mismatch");
const hashes = new Set<string>();
for (const line of new TextDecoder("utf-8", { fatal: true }).decode(bytes).split(/\r?\n/u)) {
  const value = line.trim();
  if (!value || value.startsWith("#")) continue;
  const hash = localPhishingUrlHash(value);
  if (!hash) throw Error("Source contains unsupported URL");
  hashes.add(hash);
  if (hashes.size > MAX_ENTRIES) throw Error("Snapshot capacity exceeded; do not silently truncate");
}
if (!hashes.size) throw Error("No valid active URLs");
const snapshot = JSON.stringify({version: 1, source: SOURCE, createdAt, expiresAt, hashes: [...hashes].sort()});
if (Buffer.byteLength(snapshot) > MAX_OUTPUT) throw Error("Snapshot exceeds byte bound");

function validatePrevious(bytes: Buffer): { created: number; expires: number; hashes: Set<string> } {
  const m = object(parse(bytes));
  const created = m["createdAt"], expires = m["expiresAt"], listed = m["hashes"];
  if (m["version"] !== 1 || m["source"] !== SOURCE || typeof created !== "number" || !Number.isSafeInteger(created) ||
      typeof expires !== "number" || !Number.isSafeInteger(expires) || expires <= created || expires - created > DAY ||
      !Array.isArray(listed) || listed.length < 1 || listed.length > MAX_ENTRIES ||
      listed.some(v => typeof v !== "string" || !/^[a-f0-9]{64}$/u.test(v)) || new Set(listed).size !== listed.length)
    throw Error("Invalid existing publication");
  return {created, expires, hashes: new Set(listed as string[])};
}

function matchesDerivedGeneration(previous: ReturnType<typeof validatePrevious>): boolean {
  return previous.created === createdAt && previous.expires === expiresAt &&
    previous.hashes.size === hashes.size && [...hashes].every(hash => previous.hashes.has(hash));
}

function evidence(actualBytes: Buffer | string, unchanged: boolean) {
  return {source: SOURCE, entries: hashes.size, createdAt, expiresAt, sourceSha256: expectedSha256,
    snapshotSha256: createHash("sha256").update(actualBytes).digest("hex"),
    attested, ...(attested ? {attestationSha256,operatorKeySha256} : {}), unchanged, verificationOnly:verifyOnly};
}

if (verifyOnly) {
  // Independently reconstruct the expected generation from the attested
  // source bytes, then verify the exact retained snapshot that was read.
  // No publication lock, output rewrite or runtime provider activation.
  const actual = await boundedRead(output, MAX_OUTPUT);
  if (!matchesDerivedGeneration(validatePrevious(actual)) || expiresAt <= Date.now())
    throw Error("Retained snapshot does not match the fresh attested source");
  console.log(JSON.stringify(evidence(actual,true)));
} else {
  // Cooperative single writer. Stale lock recovery requires an operator to
  // establish that the previous updater has stopped; never remove another lock.
  const lockPath = output + ".publish.lock";
  const lock = await open(lockPath, "wx", 0o600);
  const temporary = output + "." + randomUUID() + ".tmp";
  try {
    let previous: Buffer | undefined;
    try { previous = await boundedRead(output, MAX_OUTPUT); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    if (expiresAt <= Date.now()) throw Error("Source expired during compilation");
    let unchanged = false;
    if (previous) {
      const old = validatePrevious(previous);
      if (createdAt < old.created) throw Error("Source generation regressed");
      if (createdAt === old.created) {
        if (!matchesDerivedGeneration(old))
          throw Error("Conflicting source generation");
        unchanged = true;
      }
    }
    if (!unchanged) {
      const fd = await open(temporary, "wx", 0o600);
      try { await fd.writeFile(snapshot); await fd.sync(); } finally { await fd.close(); }
      if (expiresAt <= Date.now()) throw Error("Source expired before publication");
      await rename(temporary, output);
      const dir = await open(dirname(output), constants.O_RDONLY);
      try { await dir.sync(); } finally { await dir.close(); }
    }
    console.log(JSON.stringify(evidence(unchanged ? previous! : snapshot,unchanged)));
  } finally {
    await unlink(temporary).catch(() => undefined);
    try { await lock.close(); } finally { await unlink(lockPath); }
  }
}
