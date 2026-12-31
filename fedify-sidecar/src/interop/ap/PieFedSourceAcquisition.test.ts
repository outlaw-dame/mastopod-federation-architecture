import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const pin = "a".repeat(40);
const origin = "https://codeberg.org/rimu/pyfedi.git";
const gateway = "fatal: unable to access remote: The requested URL returned error: 504";
const cancelled = "error: RPC failed; curl 92 HTTP/2 stream 3 was not closed cleanly: CANCEL (err 8)\nfatal: expected 'packfile'";
const fixtureSecret = "b".repeat(32);

interface Event {
  kind: string;
  args: string[];
}

function run(candidate: { failures?: string[]; checkoutError?: boolean; wrongHead?: boolean; invalidPin?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), "piefed-source-test-"));
  try {
    const scripts = join(root, "scripts");
    const bin = join(root, "bin");
    const scratch = join(root, "scratch");
    mkdirSync(scripts);
    mkdirSync(bin);
    mkdirSync(scratch);
    const sentinel = join(scratch, "unrelated");
    writeFileSync(sentinel, "leave unchanged");
    const script = join(scripts, "bootstrap-piefed-community.sh");
    copyFileSync(resolve(process.cwd(), "interop/ap/scripts/bootstrap-piefed-community.sh"), script);
    const eventsPath = join(root, "events.jsonl");

    // Execute the real bootstrap through its source-acquisition entry point.
    // An independent fake executable records each operation and validates that no partial clone survives.
    const fake = [
      "#!/usr/bin/env node",
      "const fs = require('node:fs');",
      "const path = require('node:path');",
      "const kind = path.basename(process.argv[1]);",
      "const args = process.argv.slice(2);",
      "const log = process.env.TEST_EVENTS;",
      "const prior = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n').map(JSON.parse) : [];",
      "const record = (kind) => fs.appendFileSync(log, JSON.stringify({kind,args}) + '\\n');",
      "const fail = (m) => { console.error(m); process.exit(90); };",
      "if (kind === 'sleep') { record(kind); process.exit(0); }",
      "if (kind === 'docker') {",
      "  if (args[0] !== 'build' || !fs.existsSync(path.join(args.at(-1), 'checkout-ok'))) fail('unexpected Docker operation');",
      "  record(kind); process.exit(41);", // deliberately stop at the build boundary; no fake federation result
      "}",
      "if (kind !== 'git') fail('unexpected executable');",
      "if (args.includes('clone')) {",
      "  const clones = prior.filter(x => x.kind === 'clone');",
      "  const dest = args.at(-1);",
      "  if (args.at(-2) !== process.env.TEST_ORIGIN || process.env.GIT_TERMINAL_PROMPT !== '0' || fs.readdirSync(dest).length || clones.some(x => fs.existsSync(x.args.at(-1)))) fail('clone isolation or pin source violated');",
      "  record('clone'); fs.writeFileSync(path.join(dest, 'partial'), 'fake pack');",
      "  const failure = JSON.parse(process.env.TEST_FAILURES)[clones.length];",
      "  if (failure !== undefined) { console.error(failure); process.exit(128); }",
      "  process.exit(0);",
      "}",
      "if (args.includes('checkout')) {",
      "  record('checkout');",
      "  if (!args.includes('--detach') || args.at(-1) !== process.env.TEST_PIN) fail('checkout pin mismatch');",
      "  if (process.env.TEST_CHECKOUT_ERROR === '1') process.exit(128);",
      "  fs.writeFileSync(path.join(args[1], 'checkout-ok'), 'yes'); process.exit(0);",
      "}",
      "if (args.includes('rev-parse')) {",
      "  record('verify');",
      "  if (!args.includes('--verify') || args.at(-1) !== 'HEAD') fail('checkout verification missing');",
      "  console.log(process.env.TEST_WRONG_HEAD === '1' ? 'c'.repeat(40) : process.env.TEST_PIN); process.exit(0);",
      "}",
      "fail('unexpected Git operation');",
    ].join("\n");
    for (const name of ["git", "sleep", "docker"]) {
      const target = join(bin, name);
      writeFileSync(target, fake);
      chmodSync(target, 0o700);
    }
    const result = spawnSync("sh", [script], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        ...process.env,
        PATH: bin + ":" + (process.env["PATH"] ?? ""),
        TMPDIR: scratch,
        PIEFED_SOURCE_REPO: origin,
        PIEFED_SOURCE_COMMIT: candidate.invalidPin ? "aaa" : pin,
        PIEFED_IMAGE: "piefed-source-test:fixture",
        AP_INTEROP_PIEFED_COMMUNITY: "interop",
        PIEFED_DB_PASSWORD: fixtureSecret,
        PIEFED_ADMIN_PASSWORD: fixtureSecret,
        PIEFED_SECRET_KEY: fixtureSecret,
        TEST_EVENTS: eventsPath,
        TEST_ORIGIN: origin,
        TEST_PIN: pin,
        TEST_FAILURES: JSON.stringify(candidate.failures ?? []),
        TEST_CHECKOUT_ERROR: candidate.checkoutError ? "1" : "0",
        TEST_WRONG_HEAD: candidate.wrongHead ? "1" : "0",
      },
    });
    expect(result.error).toBeUndefined();
    const events: Event[] = existsSync(eventsPath)
      ? readFileSync(eventsPath, "utf8").trim().split("\n").map(line => JSON.parse(line) as Event)
      : [];
    expect(readdirSync(scratch)).toEqual(["unrelated"]);
    expect(readFileSync(sentinel, "utf8")).toBe("leave unchanged");
    expect(result.stderr).not.toContain(fixtureSecret);
    return { result, events, delays: events.filter(e => e.kind === "sleep").map(e => e.args[0]) };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("PieFed pinned source acquisition", () => {
  it("retries observed gateway and HTTP/2 failures in isolated directories, then verifies once and builds once", () => {
    const { result, events, delays } = run({ failures: [gateway, cancelled] });
    expect(result.status).toBe(41);
    expect(delays).toEqual(["5", "10"]);
    expect(events.map(e => e.kind)).toEqual(["clone", "sleep", "clone", "sleep", "clone", "checkout", "verify", "docker"]);
    const destinations = events.filter(e => e.kind === "clone").map(e => e.args.at(-1));
    expect(new Set(destinations).size).toBe(3);
    expect(events.at(-1)?.args.at(-1)).toBe(destinations.at(-1));
  });

  it("handles a gateway status with an explicit HTTP version", () => {
    const { result, events, delays } = run({ failures: ["HTTP/2 503"] });
    expect(result.status).toBe(41);
    expect(delays).toEqual(["5"]);
    expect(events.map(e => e.kind)).toEqual(["clone", "sleep", "clone", "checkout", "verify", "docker"]);
  });

  it("stops after four transient failures and 35 seconds of scheduled backoff", () => {
    const { result, events, delays } = run({ failures: [gateway, cancelled, gateway, cancelled] });
    expect(result.status).toBe(1);
    expect(delays).toEqual(["5", "10", "20"]);
    expect(events.map(e => e.kind)).toEqual(["clone", "sleep", "clone", "sleep", "clone", "sleep", "clone"]);
    expect(result.stderr).toContain("after 4 transient transfer attempts");
  });

  it.each([
    "fatal: Authentication failed",
    "fatal: could not read Username",
    "fatal: The requested URL returned error: 401",
    "fatal: The requested URL returned error: 403",
    "fatal: The requested URL returned error: 404",
    "fatal: The requested URL returned error: 429",
    "fatal: SSL certificate problem: unable to get local issuer certificate",
    "fatal: expected 'packfile'",
    "fatal: repository not found\n" + cancelled,
    "HTTP/2 403\n" + cancelled,
    "HTTP/2 500",
  ])("does not retry a permanent or unclassified failure: %s", failure => {
    const { result, events, delays } = run({ failures: [failure] });
    expect(result.status).toBe(1);
    expect(delays).toEqual([]);
    expect(events.map(e => e.kind)).toEqual(["clone"]);
    expect(result.stderr).toContain("non-retryable Git error");
    expect(result.stderr).not.toContain(failure);
  });

  it("does not retry a failed pinned checkout", () => {
    const { result, events, delays } = run({ checkoutError: true });
    expect(result.status).toBe(128);
    expect(delays).toEqual([]);
    expect(events.map(e => e.kind)).toEqual(["clone", "checkout"]);
  });

  it("refuses to build when the checked out HEAD is not the exact pin", () => {
    const { result, events, delays } = run({ wrongHead: true });
    expect(result.status).toBe(1);
    expect(delays).toEqual([]);
    expect(events.map(e => e.kind)).toEqual(["clone", "checkout", "verify"]);
    expect(result.stderr).toContain("does not match the pinned commit");
  });

  it("rejects a short pin before any acquisition", () => {
    const { result, events, delays } = run({ invalidPin: true });
    expect(result.status).toBe(2);
    expect(delays).toEqual([]);
    expect(events).toEqual([]);
  });
});
