import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
