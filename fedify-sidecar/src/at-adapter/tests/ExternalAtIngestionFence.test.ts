import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { ExternalAtIngestionFence } from "../ingress/ExternalAtIngestionFence.js";

// When the shared fleet-mode authority is lost the marker expires after its
// TTL (15 s) and an opposite-mode deployment may start. External intake must
// stop immediately, not after graceful shutdown has awaited unrelated teardown
// that can stall until the 30 s forced exit.

const never = () => new Promise<void>(() => undefined);

describe("ExternalAtIngestionFence", () => {
  it("stops Jetstream and starts stopping Sync intake synchronously when fenced", () => {
    const fence = new ExternalAtIngestionFence();
    const jetstream = { shutdown: vi.fn() };
    const sync = { stop: vi.fn(never) };
    expect(fence.registerJetstream(jetstream)).toBe(true);
    expect(fence.registerSyncIntake(sync)).toBe(true);

    fence.fence();

    // No await: both stops began inside fence().
    expect(jetstream.shutdown).toHaveBeenCalledOnce();
    expect(sync.stop).toHaveBeenCalledOnce();
    expect(fence.isFenced).toBe(true);
  });

  it("shares one Sync stop between the fence and graceful shutdown", async () => {
    const fence = new ExternalAtIngestionFence();
    let finish: (() => void) | undefined;
    const sync = { stop: vi.fn(() => new Promise<void>((resolve) => { finish = resolve; })) };
    fence.registerSyncIntake(sync);

    fence.fence();
    const fromShutdown = fence.stopSyncIntake();
    finish?.();
    await fromShutdown;

    expect(sync.stop).toHaveBeenCalledOnce();
  });

  it("keeps a Sync stop failure visible to graceful shutdown and logs it for the fence", async () => {
    const error = vi.fn();
    const fence = new ExternalAtIngestionFence({ error });
    fence.registerSyncIntake({ stop: vi.fn(async () => { throw new Error("redis down"); }) });

    fence.fence();
    await expect(fence.stopSyncIntake()).rejects.toThrow("redis down");
    expect(error).toHaveBeenCalledOnce();
  });

  it("refuses to start intake that registers after the fence closed", () => {
    const fence = new ExternalAtIngestionFence();
    fence.fence();

    const jetstream = { shutdown: vi.fn() };
    expect(fence.registerJetstream(jetstream)).toBe(false);
    expect(jetstream.shutdown).toHaveBeenCalledOnce();

    const sync = { stop: vi.fn(never) };
    expect(fence.registerSyncIntake(sync)).toBe(false);
    expect(sync.stop).toHaveBeenCalledOnce();
  });
});

describe("sidecar mode-authority wiring", () => {
  const source = readFileSync(fileURLToPath(new URL("../../index.ts", import.meta.url)), "utf8");

  it("fences external intake before starting graceful shutdown on authority loss", () => {
    const start = source.indexOf("External AT ingestion mode authority was lost");
    expect(start).toBeGreaterThan(-1);
    const callback = source.slice(start, source.indexOf("});", start));
    const fenceAt = callback.indexOf("externalAtIngestionFence.fence()");
    const shutdownAt = callback.indexOf("shutdown(\"external-ingestion-mode-lost\")");
    expect(fenceAt).toBeGreaterThan(-1);
    expect(shutdownAt).toBeGreaterThan(fenceAt);
  });

  it("registers both intakes with the fence so late starts are refused", () => {
    expect(source).toContain("externalAtIngestionFence.registerJetstream(atJetstreamService)");
    expect(source).toContain("externalAtIngestionFence.registerSyncIntake(atExternalFirehoseRuntime)");
    expect(source).toContain("await externalAtIngestionFence.stopSyncIntake()");
  });
});
