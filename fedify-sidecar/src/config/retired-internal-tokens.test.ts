import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  INTERNAL_TOKEN_ENV_NAMES,
  assertNoRetiredInternalTokens,
  isRetiredInternalToken,
} from "./retired-internal-tokens.js";

// Built at runtime so no retired literal sits in the source: the old local-dev
// SIDECAR_TOKEN default (not a secret, but publicly known).
const RETIRED = ["sidecar", "local", "token"].join("-");

describe("retired internal tokens", () => {
  it("recognises a retired value, trimmed", () => {
    expect(isRetiredInternalToken(RETIRED)).toBe(true);
    expect(isRetiredInternalToken(`  ${RETIRED}\n`)).toBe(true);
  });

  it("retires the old local-dev ACTIVITYPODS_TOKEN default", () => {
    expect(isRetiredInternalToken(["local", "dev", "token"].join("-"))).toBe(true);
  });

  it("accepts fresh and empty values", () => {
    expect(isRetiredInternalToken(randomBytes(32).toString("hex"))).toBe(false);
    expect(isRetiredInternalToken("")).toBe(false);
    expect(isRetiredInternalToken(undefined)).toBe(false);
    expect(() => assertNoRetiredInternalTokens({})).not.toThrow();
    expect(() =>
      assertNoRetiredInternalTokens({ ACTIVITYPODS_TOKEN: randomBytes(32).toString("hex") }),
    ).not.toThrow();
  });

  it("refuses to start with a retired value in any internal token variable", () => {
    for (const name of INTERNAL_TOKEN_ENV_NAMES) {
      expect(() => assertNoRetiredInternalTokens({ [name]: RETIRED })).toThrow(name);
    }
  });
});

describe("no copy of a retired token is left in the repository", () => {
  // Scans every tracked file for any string whose SHA-256 is a retired
  // fingerprint, so a reintroduced literal fails CI. Untracked files (for
  // example a local .env.local) are deliberately not read.
  it("finds none", async () => {
    const { execFileSync } = await import("node:child_process");
    const { lstatSync, readFileSync } = await import("node:fs");
    const { dirname, join } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
    let files: string[];
    try {
      files = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 })
        .toString("utf8")
        .split("\0")
        .filter(Boolean);
    } catch {
      return; // No git checkout (e.g. inside an image build): nothing to scan.
    }
    expect(files.length).toBeGreaterThan(100);
    const offenders: string[] = [];
    for (const rel of files) {
      const full = join(repoRoot, rel);
      let size: number;
      try {
        const stat = lstatSync(full);
        if (!stat.isFile()) continue;
        size = stat.size;
      } catch {
        continue;
      }
      if (size > 2_000_000) continue;
      const text = readFileSync(full).toString("latin1");
      for (const run of text.match(/[A-Za-z0-9_-]{8,128}/g) ?? []) {
        if (isRetiredInternalToken(run.replace(/^-+|-+$/g, ""))) {
          offenders.push(rel);
          break;
        }
      }
    }
    expect(offenders).toEqual([]);
  });
});
