/**
 * EmbeddingModel
 *
 * Singleton wrapper around the all-MiniLM-L6-v2 ONNX pipeline (via
 * @xenova/transformers). Embeddings are 384-dimensional, mean-pooled, and
 * L2-normalized — making cosine similarity equivalent to a dot product.
 *
 * The pipeline is loaded lazily on first call to embed() and shared across
 * all subsequent invocations. If the model cannot be loaded (network, disk,
 * or permission failure), tryEmbed() returns null and keyword evaluation
 * degrades gracefully to literal-only matching (fail-open).
 *
 * Environment variables:
 *   HF_CACHE_DIR  — local model cache directory (the image sets /app/models,
 *                   where the model is baked in at build time)
 */

// Type-only: the library itself is imported when the model is first loaded. Its native ONNX runtime
// can fail to load on a given host, and that must cost only semantic matching (fail-open), never the
// sidecar's startup.
import type { FeatureExtractionPipeline } from "@xenova/transformers";

import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { join } from "node:path";

import { logger } from "../../utils/logger.js";

const MODEL_ID = "Xenova/all-MiniLM-L6-v2";
// Pinned, so a change upstream can't swap the model under us. The digest is the
// Hugging Face LFS sha256 of onnx/model_quantized.onnx at this revision.
export const MODEL_REVISION = "751bff37182d3f1213fa05d7196b954e230abad9";
export const MODEL_ONNX_SHA256 = "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1";
const MODEL_ONNX_FILE = "onnx/model_quantized.onnx";
export const EMBEDDING_DIM = 384;

function sha256OfFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(path).on("error", reject).on("data", (chunk) => hash.update(chunk)).on("end", () => resolve(hash.digest("hex")));
  });
}

/** Refuse a cached model file whose digest isn't the pinned one. */
export async function verifyCachedModel(cacheDir: string): Promise<boolean> {
  // transformers.js keeps a pinned (non-main) revision under its own folder.
  const file = join(cacheDir, MODEL_ID, MODEL_REVISION, MODEL_ONNX_FILE);
  if (!existsSync(file)) return false;
  const digest = await sha256OfFile(file);
  if (digest !== MODEL_ONNX_SHA256) throw new Error(`Embedding model digest mismatch: ${digest}`);
  return true;
}

async function loadPipeline(): Promise<FeatureExtractionPipeline> {
  const { pipeline, env } = await import("@xenova/transformers");
  // The image bakes the model into HF_CACHE_DIR (see the Dockerfile).
  if (process.env["HF_CACHE_DIR"]) env.cacheDir = process.env["HF_CACHE_DIR"];
  const cacheDir = env.cacheDir;
  // A bad cached file is refused before it is loaded; one downloaded now is checked before use.
  await verifyCachedModel(cacheDir);
  const loaded = (await pipeline("feature-extraction", MODEL_ID, { quantized: true, revision: MODEL_REVISION })) as FeatureExtractionPipeline;
  if (!(await verifyCachedModel(cacheDir))) throw new Error("Embedding model could not be verified");
  return loaded;
}

/** Download the pinned model into `cacheDir` and check its digest (used at image build). */
export async function prefetchEmbeddingModel(cacheDir: string): Promise<void> {
  const { pipeline, env } = await import("@xenova/transformers");
  env.cacheDir = cacheDir;
  await pipeline("feature-extraction", MODEL_ID, { quantized: true, revision: MODEL_REVISION });
  if (!(await verifyCachedModel(cacheDir))) throw new Error("Embedding model not found after download");
}

// ---------------------------------------------------------------------------
// Singleton pipeline
// ---------------------------------------------------------------------------

let loadPromise: Promise<FeatureExtractionPipeline> | null = null;

function getOrLoad(): Promise<FeatureExtractionPipeline> {
  if (!loadPromise) {
    loadPromise = loadPipeline().catch((err: unknown) => {
      // Allow a retry on the next call — don't cache the failure permanently.
      loadPromise = null;
      throw err;
    });
  }
  return loadPromise;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Health: the model fails open, so its state has to be visible in the log
// ---------------------------------------------------------------------------

const USAGE_REPORT_INTERVAL_MS = 60 * 60 * 1000;
const usage = { embedded: 0, failed: 0 };
let usageTimer: ReturnType<typeof setInterval> | null = null;
let lastUnavailableReason: string | null = null;

function reportUnavailable(err: unknown): void {
  const reason = err instanceof Error ? err.message : String(err);
  if (reason === lastUnavailableReason) return;
  lastUnavailableReason = reason;
  logger.warn("Embedding model unavailable: semantic keyword rules are skipped", { model: MODEL_ID, error: reason });
}

function startUsageReport(): void {
  if (usageTimer) return;
  usageTimer = setInterval(() => {
    if (usage.embedded === 0 && usage.failed === 0) return;
    logger.info("Embedding model usage", { model: MODEL_ID, ...usage, periodMs: USAGE_REPORT_INTERVAL_MS });
    usage.embedded = 0;
    usage.failed = 0;
  }, USAGE_REPORT_INTERVAL_MS);
  usageTimer.unref?.();
}

/** Embeds a fixed text and checks the result is a unit vector of the expected size. */
export async function selfTestEmbedding(): Promise<{ dims: number; norm: number }> {
  const vector = await embed("embedding model self-test");
  let sum = 0;
  for (const value of vector) sum += value * value;
  const norm = Math.sqrt(sum);
  if (vector.length !== EMBEDDING_DIM || !Number.isFinite(norm) || Math.abs(norm - 1) > 1e-3) {
    throw new Error(`Embedding self-test failed: ${vector.length} dimensions, norm ${norm}`);
  }
  return { dims: vector.length, norm };
}

/**
 * Pre-warm the model pipeline in the background. Call this during sidecar
 * startup if semantic keyword rules are active, so the first inbound message
 * does not pay the ~2–5 s model load cost. It also runs one self-test
 * embedding and logs whether the model is ready, since the model fails open.
 */
export function prewarmEmbeddingModel(): void {
  const started = Date.now();
  startUsageReport();
  void selfTestEmbedding()
    .then(({ dims, norm }) => {
      lastUnavailableReason = null;
      logger.info("Embedding model ready", {
        model: MODEL_ID,
        revision: MODEL_REVISION,
        loadMs: Date.now() - started,
        dims,
        norm: Number(norm.toFixed(6)),
      });
    })
    .catch(reportUnavailable);
}

/**
 * Embed `text` with all-MiniLM-L6-v2 (mean pool, L2-normalize).
 * Returns a Float32Array of length 384.
 * Throws on model load failure or pipeline error.
 *
 * Input is truncated at 512 chars — well within the model's 256-token
 * context window for typical Latin-script content.
 */
export async function embed(text: string): Promise<Float32Array> {
  const pipe = await getOrLoad();
  const truncated = text.length > 512 ? text.slice(0, 512) : text;
  // The pipeline returns a Tensor; .data is the underlying TypedArray.
  const output = await pipe(truncated, { pooling: "mean", normalize: true });
  return output.data as Float32Array;
}

/**
 * Fail-open wrapper around embed(). Returns null instead of throwing when the
 * model is unavailable, allowing callers to skip semantic checks gracefully.
 */
export async function tryEmbed(text: string): Promise<Float32Array | null> {
  startUsageReport();
  try {
    const vector = await embed(text);
    usage.embedded += 1;
    return vector;
  } catch (err) {
    usage.failed += 1;
    reportUnavailable(err);
    return null;
  }
}
