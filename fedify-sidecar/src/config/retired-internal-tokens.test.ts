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
  // Scans this repository for any string whose SHA-256 is a retired
  // fingerprint, so a reintroduced literal fails CI.
  it("finds none", async () => {
    const { readdirSync, readFileSync, statSync } = await import("node:fs");
    const { dirname, extname, join, relative } = await import("node:path");
    const { fileURLToPath } = await import("node:url");
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
    const skipDirs = new Set(["node_modules", ".git", "dist", "build", "coverage", ".local", "data"]);
    const exts = new Set([".ts", ".js", ".cjs", ".mjs", ".sh", ".md", ".json", ".yml", ".yaml", ".example", ".py"]);
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!skipDirs.has(entry.name)) walk(full);
          continue;
        }
        if (!exts.has(extname(entry.name)) && !entry.name.startsWith(".env")) continue;
        if (statSync(full).size > 2_000_000) continue;
        const text = readFileSync(full, "utf8");
        for (const run of text.match(/[A-Za-z0-9_-]{8,128}/g) ?? []) {
          if (isRetiredInternalToken(run.replace(/^-+|-+$/g, ""))) {
            offenders.push(relative(repoRoot, full));
            break;
          }
        }
      }
    };
    walk(repoRoot);
    expect(offenders).toEqual([]);
  });
});
