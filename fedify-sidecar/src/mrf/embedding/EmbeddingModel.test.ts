import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MODEL_REVISION, MODEL_ONNX_SHA256, verifyCachedModel } from "./EmbeddingModel.js";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "embed-cache-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("embedding model cache", () => {
  it("pins a full revision and digest", () => {
    expect(MODEL_REVISION).toMatch(/^[0-9a-f]{40}$/);
    expect(MODEL_ONNX_SHA256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("reports a missing cached model so it can be downloaded", async () => {
    await expect(verifyCachedModel(tempDir())).resolves.toBe(false);
  });

  it("refuses a cached model whose digest is not the pinned one", async () => {
    const dir = tempDir();
    mkdirSync(join(dir, "Xenova/all-MiniLM-L6-v2", MODEL_REVISION, "onnx"), { recursive: true });
    writeFileSync(join(dir, "Xenova/all-MiniLM-L6-v2", MODEL_REVISION, "onnx/model_quantized.onnx"), "not the model");
    await expect(verifyCachedModel(dir)).rejects.toThrow(/digest mismatch/);
  });
});

describe("loading the embedding model", () => {
  afterEach(() => { vi.resetModules(); vi.doUnmock("@xenova/transformers"); delete process.env["HF_CACHE_DIR"]; });

  it("refuses a model it could not check against the pinned digest", async () => {
    const dir = tempDir();
    process.env["HF_CACHE_DIR"] = dir;
    // A download that leaves no file behind (or a cache it can't write) can't be verified.
    vi.doMock("@xenova/transformers", () => ({ env: { cacheDir: "" }, pipeline: vi.fn(async () => vi.fn()) }));
    const { tryEmbed } = await import("./EmbeddingModel.js");
    await expect(tryEmbed("hello")).resolves.toBeNull();
  });

  it("refuses a downloaded model whose digest is wrong", async () => {
    const dir = tempDir();
    process.env["HF_CACHE_DIR"] = dir;
    vi.doMock("@xenova/transformers", () => ({
      env: { cacheDir: "" },
      pipeline: vi.fn(async () => {
        const folder = join(dir, "Xenova/all-MiniLM-L6-v2", MODEL_REVISION, "onnx");
        mkdirSync(folder, { recursive: true });
        writeFileSync(join(folder, "model_quantized.onnx"), "tampered");
        return vi.fn();
      }),
    }));
    const { embed } = await import("./EmbeddingModel.js");
    await expect(embed("hello")).rejects.toThrow(/digest mismatch/);
  });

  it("says once when the model is unavailable, since it fails open", async () => {
    process.env["HF_CACHE_DIR"] = tempDir();
    const warn = vi.fn();
    vi.doMock("../../utils/logger.js", () => ({ logger: { warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
    vi.doMock("@xenova/transformers", () => ({ env: { cacheDir: "" }, pipeline: vi.fn(async () => vi.fn()) }));
    const { tryEmbed, prewarmEmbeddingModel } = await import("./EmbeddingModel.js");
    await expect(tryEmbed("one")).resolves.toBeNull();
    await expect(tryEmbed("two")).resolves.toBeNull();
    prewarmEmbeddingModel();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/Embedding model unavailable/);
    vi.doUnmock("../../utils/logger.js");
  });
});
