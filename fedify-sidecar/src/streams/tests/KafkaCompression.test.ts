import { afterEach, describe, expect, it } from "vitest";
import kafkaJs from "kafkajs";
import {
  defaultRedpandaCompressionName,
  ensureRedpandaCompressionCodec,
  hasNativeZstdSupport,
  parseZstdLevel,
  parseZstdBatchLimit,
  DEFAULT_ZSTD_MAX_BATCH_BYTES,
  resolveConfiguredRedpandaCompression,
  resolveRedpandaCompression,
} from "../kafka-compression.js";

const { CompressionCodecs, CompressionTypes } = kafkaJs;
const originalCompression = process.env["REDPANDA_COMPRESSION"];
const originalLevel = process.env["REDPANDA_ZSTD_LEVEL"];
const originalLimit = process.env["REDPANDA_ZSTD_MAX_BATCH_BYTES"];

afterEach(() => {
  if (originalLimit === undefined) delete process.env["REDPANDA_ZSTD_MAX_BATCH_BYTES"];
  else process.env["REDPANDA_ZSTD_MAX_BATCH_BYTES"] = originalLimit;
  if (originalCompression === undefined) {
    delete process.env["REDPANDA_COMPRESSION"];
  } else {
    process.env["REDPANDA_COMPRESSION"] = originalCompression;
  }
  if (originalLevel === undefined) {
    delete process.env["REDPANDA_ZSTD_LEVEL"];
  } else {
    process.env["REDPANDA_ZSTD_LEVEL"] = originalLevel;
  }
});

describe("Redpanda Kafka compression", () => {
  it("recognizes the exact Node runtime boundaries for built-in Zstd", () => {
    expect(hasNativeZstdSupport("20.19.0")).toBe(false);
    expect(hasNativeZstdSupport("21.7.3")).toBe(false);
    expect(hasNativeZstdSupport("22.14.9")).toBe(false);
    expect(hasNativeZstdSupport("22.15.0")).toBe(true);
    expect(hasNativeZstdSupport("22.23.2")).toBe(true);
    expect(hasNativeZstdSupport("23.0.0")).toBe(false);
    expect(hasNativeZstdSupport("23.7.9")).toBe(false);
    expect(hasNativeZstdSupport("23.8.0")).toBe(true);
    expect(hasNativeZstdSupport("24.0.0")).toBe(true);
  });

  it("defaults to Zstd where Node.js has it natively, and gzip elsewhere", () => {
    delete process.env["REDPANDA_COMPRESSION"];
    expect(defaultRedpandaCompressionName("22.24.0")).toBe("zstd");
    expect(defaultRedpandaCompressionName("24.0.0")).toBe("zstd");
    expect(defaultRedpandaCompressionName("22.14.0")).toBe("gzip");
    expect(defaultRedpandaCompressionName("20.19.0")).toBe("gzip");
    const expected = hasNativeZstdSupport()
      ? { name: "zstd", type: CompressionTypes.ZSTD }
      : { name: "gzip", type: CompressionTypes.GZIP };
    expect(resolveRedpandaCompression()).toMatchObject(expected);
    expect(resolveConfiguredRedpandaCompression("zstd")).toMatchObject(expected);
    expect(ensureRedpandaCompressionCodec("zstd")).toBe(expected.type);
  });

  it("keeps an explicit gzip setting authoritative", () => {
    process.env["REDPANDA_COMPRESSION"] = "gzip";
    expect(resolveConfiguredRedpandaCompression("zstd")).toMatchObject({
      name: "gzip",
      type: CompressionTypes.GZIP,
    });
    delete process.env["REDPANDA_COMPRESSION"];
  });

  it("keeps explicit Zstd authoritative on capable runtimes and fails closed otherwise", () => {
    process.env["REDPANDA_COMPRESSION"] = "zstd";
    if (!hasNativeZstdSupport()) {
      expect(() => resolveConfiguredRedpandaCompression("gzip")).toThrow(/requires Node\.js >=22\.15/u);
      return;
    }
    expect(resolveConfiguredRedpandaCompression("gzip")).toMatchObject({
      name: "zstd",
      type: CompressionTypes.ZSTD,
      zstdLevel: 1,
    });
  });

  it("uses benchmark-selected Zstd level 1 by default and validates explicit levels", () => {
    delete process.env["REDPANDA_ZSTD_LEVEL"];
    expect(parseZstdLevel()).toBe(1);
    expect(parseZstdLevel("-5")).toBe(-5);
    expect(parseZstdLevel("3")).toBe(3);
    expect(parseZstdLevel("22")).toBe(22);
    expect(() => parseZstdLevel("1.5")).toThrow(/integer/u);
    expect(() => parseZstdLevel("23")).toThrow(/between/u);
    expect(() => parseZstdLevel("-131073")).toThrow(/between/u);
  });

  it("keeps gzip and none available without optional KafkaJS plugins", () => {
    expect(resolveRedpandaCompression("gzip")).toEqual({
      name: "gzip",
      type: CompressionTypes.GZIP,
    });
    expect(resolveRedpandaCompression("none")).toEqual({
      name: "none",
      type: CompressionTypes.None,
    });
  });

  it("fails closed for codecs Redpanda supports but KafkaJS does not bundle", () => {
    expect(() => resolveRedpandaCompression("lz4")).toThrow(/not bundled by KafkaJS/u);
    expect(() => resolveRedpandaCompression("snappy")).toThrow(/not bundled by KafkaJS/u);
    expect(() => resolveRedpandaCompression("brotli")).toThrow(/Unsupported REDPANDA_COMPRESSION/u);
  });

  it("round-trips representative ActivityPub JSON with native Zstd when available", async () => {
    process.env["REDPANDA_COMPRESSION"] = "zstd";
    if (!hasNativeZstdSupport()) {
      expect(() => resolveRedpandaCompression()).toThrow(/requires Node\.js >=22\.15/u);
      return;
    }

    const resolved = resolveRedpandaCompression();
    expect(resolved.name).toBe("zstd");
    expect(resolved.type).toBe(CompressionTypes.ZSTD);
    expect(resolved.zstdLevel).toBe(1);

    const codecFactory = CompressionCodecs[CompressionTypes.ZSTD];
    expect(codecFactory).toBeTypeOf("function");
    const codec = codecFactory!();

    const activity = Buffer.from(JSON.stringify({
      "@context": "https://www.w3.org/ns/activitystreams",
      id: "https://pod.example/activities/123",
      type: "Create",
      actor: "https://pod.example/alice",
      to: ["https://www.w3.org/ns/activitystreams#Public"],
      object: {
        id: "https://pod.example/objects/123",
        type: "Note",
        content: "ActivityPods public stream compression proof ".repeat(300),
        attributedTo: "https://pod.example/alice",
      },
    }));

    const compressed = await codec.compress({ buffer: activity } as never);
    const decompressed = await codec.decompress(compressed);

    expect(Buffer.from(decompressed).equals(activity)).toBe(true);
    expect(compressed.byteLength).toBeLessThan(activity.byteLength);
  });

  it("validates expanded batch limits independently of record and fetch limits", () => {
    delete process.env["REDPANDA_ZSTD_MAX_BATCH_BYTES"];
    expect(parseZstdBatchLimit()).toBe(DEFAULT_ZSTD_MAX_BATCH_BYTES);
    expect(parseZstdBatchLimit(String(16*1024*1024))).toBe(16*1024*1024);
    for (const invalid of ["0","Infinity","1e9","-1","32MiB","16777215","268435457","16777216.5"]) {
      expect(()=>parseZstdBatchLimit(invalid)).toThrow(/Invalid REDPANDA_ZSTD_MAX_BATCH_BYTES/u);
    }
  });

  it("bounds native decode expansion and refuses new unreadable batches while retaining rollback decode", async () => {
    if (!hasNativeZstdSupport()) return;
    const ceiling=16*1024*1024;
    process.env["REDPANDA_ZSTD_MAX_BATCH_BYTES"]=String(2*ceiling);
    resolveRedpandaCompression("zstd");
    const oldWriter=CompressionCodecs[CompressionTypes.ZSTD]!();
    const max=Buffer.alloc(ceiling,0x61);
    const oversized=Buffer.alloc(ceiling+1,0x62);
    const historical=await oldWriter.compress({buffer:oversized} as never);
    expect(historical.byteLength).toBeLessThan(65536);
    process.env["REDPANDA_ZSTD_MAX_BATCH_BYTES"]=String(ceiling);
    resolveRedpandaCompression("zstd");
    const bounded=CompressionCodecs[CompressionTypes.ZSTD]!();
    const encoded=await bounded.compress({buffer:max} as never);
    expect((await bounded.decompress(encoded)).equals(max)).toBe(true);
    await expect(bounded.compress({buffer:oversized} as never)).rejects.toThrow(/ceiling/u);
    await expect(bounded.decompress(historical)).rejects.toThrow();
    await expect(bounded.decompress(Buffer.from("not a zstd frame"))).rejects.toThrow();
    resolveRedpandaCompression("gzip");
    const rollbackReader=CompressionCodecs[CompressionTypes.ZSTD]!();
    expect((await rollbackReader.decompress(encoded)).equals(max)).toBe(true);
    await expect(rollbackReader.decompress(historical)).rejects.toThrow();
    // Re-open using the coordinated historical budget. Rejection did not
    // mutate a stored batch or disable its subsequent authorized replay.
    process.env["REDPANDA_ZSTD_MAX_BATCH_BYTES"]=String(2*ceiling);
    resolveRedpandaCompression("gzip");
    expect((await CompressionCodecs[CompressionTypes.ZSTD]!().decompress(historical)).equals(oversized)).toBe(true);
  });

  it("keeps the Zstd decoder registered after switching new writes to gzip on capable runtimes", () => {
    process.env["REDPANDA_COMPRESSION"] = "zstd";
    if (!hasNativeZstdSupport()) {
      expect(() => resolveRedpandaCompression()).toThrow(/requires Node\.js >=22\.15/u);
      return;
    }

    resolveRedpandaCompression();
    process.env["REDPANDA_COMPRESSION"] = "gzip";
    expect(resolveRedpandaCompression()).toMatchObject({
      name: "gzip",
      type: CompressionTypes.GZIP,
    });
    expect(CompressionCodecs[CompressionTypes.ZSTD]).toBeTypeOf("function");
  });
});
