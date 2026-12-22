import * as zlib from "node:zlib";
import kafkaJs from "kafkajs";
import type { CompressionTypes as CompressionType } from "kafkajs";

const { CompressionCodecs, CompressionTypes } = kafkaJs;

export type RedpandaCompressionName = "none" | "gzip" | "zstd";
export interface ResolvedRedpandaCompression {
  name: RedpandaCompressionName;
  type: CompressionType;
  zstdLevel?: number;
}

// Repeated live Redpanda trials and a three-broker RF3 proof select level 1 as
// the best balanced operating point for this ActivityPub event-log workload:
// it preserves low tail latency while materially reducing CPU and increasing
// throughput, without increasing replicated disk/network versus GZIP.
const DEFAULT_ZSTD_LEVEL = 1;
const MIN_ZSTD_LEVEL = -131072;
const MAX_ZSTD_LEVEL = 22;

// Bound the expanded *record batch*, not an individual message or compressed
// fetch. Raw AT Sync events already have an 8 MiB serialized event budget.
// 64 MiB is a conservative candidate for mixed AP/AT batches; verify retained
// history before deployment. Both Zstd writes and reads use the same ceiling.
export const DEFAULT_ZSTD_MAX_BATCH_BYTES = 64 * 1024 * 1024;
const MIN_ZSTD_MAX_BATCH_BYTES = 16 * 1024 * 1024;
const MAX_ZSTD_MAX_BATCH_BYTES = 256 * 1024 * 1024;

export function parseZstdBatchLimit(raw = process.env["REDPANDA_ZSTD_MAX_BATCH_BYTES"]): number {
  if (raw === undefined || raw === "") return DEFAULT_ZSTD_MAX_BATCH_BYTES;
  if (!/^\d+$/u.test(raw)) throw new Error("Invalid REDPANDA_ZSTD_MAX_BATCH_BYTES");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < MIN_ZSTD_MAX_BATCH_BYTES ||
      value > MAX_ZSTD_MAX_BATCH_BYTES) throw new Error("Invalid REDPANDA_ZSTD_MAX_BATCH_BYTES");
  return value;
}

function batchTooLarge(): Error {
  return new Error("Redpanda Zstd record batch exceeds configured expanded byte ceiling");
}


type EncoderLike = { buffer: Buffer };
type KafkaCodec = {
  compress(encoder: EncoderLike): Promise<Buffer>;
  decompress(buffer: Buffer): Promise<Buffer>;
};

type ZstdCallback = (error: Error | null, result: Buffer) => void;
type ZstdCapableZlib = typeof zlib & {
  zstdCompress?: (buffer: Buffer, options: Record<string, unknown>, callback: ZstdCallback) => void;
  zstdDecompress?: (buffer: Buffer, options: Record<string, unknown>, callback: ZstdCallback) => void;
};

function parseNodeVersion(version = process.versions.node): { major: number; minor: number } {
  const [majorRaw, minorRaw] = version.split(".");
  return {
    major: Number.parseInt(majorRaw ?? "0", 10),
    minor: Number.parseInt(minorRaw ?? "0", 10),
  };
}

export function hasNativeZstdSupport(version = process.versions.node): boolean {
  const { major, minor } = parseNodeVersion(version);
  if (major < 22) return false;
  if (major === 22) return minor >= 15;
  if (major === 23) return minor >= 8;
  return true;
}

/**
 * Zstd is the default wherever this Node.js runtime has it natively
 * (>=22.15, >=23.8, or a later major), which every image we ship does; gzip
 * is the fallback elsewhere. Every consumer in this service registers the
 * Zstd decoder on capable runtimes (see resolveRedpandaCompression), so a
 * Zstd producer stays readable. A cluster that still runs a consumer on a
 * runtime without native Zstd pins REDPANDA_COMPRESSION=gzip until that
 * consumer is upgraded; REDPANDA_COMPRESSION always wins.
 */
export function defaultRedpandaCompressionName(version = process.versions.node): RedpandaCompressionName {
  return hasNativeZstdSupport(version) ? "zstd" : "gzip";
}

export function parseZstdLevel(raw = process.env["REDPANDA_ZSTD_LEVEL"]): number {
  if (raw === undefined || raw === "") return DEFAULT_ZSTD_LEVEL;
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(`REDPANDA_ZSTD_LEVEL must be an integer, got ${raw}`);
  }
  const level = Number(raw);
  if (!Number.isSafeInteger(level) || level < MIN_ZSTD_LEVEL || level > MAX_ZSTD_LEVEL) {
    throw new Error(
      `REDPANDA_ZSTD_LEVEL must be between ${MIN_ZSTD_LEVEL} and ${MAX_ZSTD_LEVEL}, got ${raw}`,
    );
  }
  return level;
}

function zstdOptions(level: number): Record<string, unknown> {
  const compressionLevelConstant = (zlib.constants as unknown as Record<string, number>)[
    "ZSTD_c_compressionLevel"
  ];
  if (compressionLevelConstant === undefined) {
    throw new Error("Node.js runtime does not expose the Zstd compression-level constant");
  }
  return { params: { [compressionLevelConstant]: level } };
}

function registerNativeZstdCodec(level: number): void {
  if (!hasNativeZstdSupport()) {
    throw new Error(
      `REDPANDA_COMPRESSION=zstd requires Node.js >=22.15, Node.js >=23.8, or a later major; current runtime is ${process.versions.node}`,
    );
  }

  const native = zlib as ZstdCapableZlib;
  if (typeof native.zstdCompress !== "function" || typeof native.zstdDecompress !== "function") {
    throw new Error(
      `REDPANDA_COMPRESSION=zstd was requested but this Node.js ${process.versions.node} build has no native Zstd support`,
    );
  }

  const options = zstdOptions(level);
  const maxOutputLength = parseZstdBatchLimit();
  const windowLogMax = (zlib.constants as unknown as Record<string, number>)["ZSTD_d_windowLogMax"];
  if (windowLogMax === undefined) {
    throw new Error("Node.js runtime does not expose the Zstd decompression window limit");
  }
  const decodeOptions = {
    maxOutputLength,
    params: { [windowLogMax]: Math.ceil(Math.log2(maxOutputLength)) },
  };
  const compress = native.zstdCompress.bind(native);
  const decompress = native.zstdDecompress.bind(native);

  CompressionCodecs[CompressionTypes.ZSTD] = () =>
    ({
      compress: async (encoder: EncoderLike): Promise<Buffer> =>
        await new Promise<Buffer>((resolve, reject) => {
          if (encoder.buffer.byteLength > maxOutputLength) { reject(batchTooLarge()); return; }
          compress(encoder.buffer, options, (error, result) => {
            if (error) reject(error);
            else resolve(result);
          });
        }),
      decompress: async (buffer: Buffer): Promise<Buffer> =>
        await new Promise<Buffer>((resolve, reject) => {
          // Native convenience API enforces expanded output size while decoding;
          // never allocate an unbounded decompressed buffer then check its size.
          decompress(buffer, decodeOptions, (error, result) => {
            if (error) reject(error);
            else if (result.byteLength > maxOutputLength) reject(batchTooLarge());
            else resolve(result);
          });
        }),
    }) satisfies KafkaCodec;
}

export function resolveRedpandaCompression(
  raw = process.env["REDPANDA_COMPRESSION"] ?? defaultRedpandaCompressionName(),
): ResolvedRedpandaCompression {
  const name = raw.trim().toLowerCase();

  // Kafka logs can contain batches written before a producer codec rollback.
  // On capable runtimes, keep the Zstd decoder registered even when new
  // batches are configured as gzip/none so historical Zstd batches remain
  // consumable during and after a compression-only rollback.
  if (name !== "zstd" && hasNativeZstdSupport()) {
    registerNativeZstdCodec(DEFAULT_ZSTD_LEVEL);
  }

  switch (name) {
    case "none":
      return { name, type: CompressionTypes.None };
    case "gzip":
      return { name, type: CompressionTypes.GZIP };
    case "zstd": {
      const zstdLevel = parseZstdLevel();
      registerNativeZstdCodec(zstdLevel);
      return { name, type: CompressionTypes.ZSTD, zstdLevel };
    }
    case "snappy":
    case "lz4":
      throw new Error(
        `REDPANDA_COMPRESSION=${name} is supported by Redpanda but not bundled by KafkaJS; use zstd (preferred), gzip, or none instead of failing later during produce/consume`,
      );
    default:
      throw new Error(
        `Unsupported REDPANDA_COMPRESSION=${raw}; expected zstd, gzip, or none`,
      );
  }
}

/**
 * Resolve process-level Redpanda compression while tolerating the repository's
 * historical `process.env.REDPANDA_COMPRESSION || "zstd"` call shape. When the
 * environment is actually unset, a caller-supplied literal `zstd` is treated as
 * the old implicit default and mapped to the rolling-upgrade-safe package
 * default. Explicit deployment configuration remains authoritative.
 */
export function resolveConfiguredRedpandaCompression(raw?: string): ResolvedRedpandaCompression {
  const configured = process.env["REDPANDA_COMPRESSION"];
  const selected =
    configured !== undefined
      ? configured
      : raw === undefined || raw.trim().toLowerCase() === "zstd"
        ? defaultRedpandaCompressionName()
        : raw;
  return resolveRedpandaCompression(selected);
}

export function ensureRedpandaCompressionCodec(raw?: string): CompressionType {
  return resolveConfiguredRedpandaCompression(raw).type;
}
