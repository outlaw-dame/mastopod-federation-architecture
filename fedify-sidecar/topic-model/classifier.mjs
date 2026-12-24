/** The classifier trained on the model's vectors: classifier.json has a row of weights per category (README.md says how they were made). */
import { readFileSync } from "node:fs";

/** The category a vector belongs to, and how sure that is, from 0 to 1. */
export function classifier({ categories, dims, scale, weights } = JSON.parse(readFileSync(new URL("./classifier.json", import.meta.url), "utf8"))) {
  const bytes = Buffer.from(weights, "base64");
  const width = dims + 1;
  if (bytes.length !== categories.length * width * 2) throw new Error("The topic classifier's weights don't fit its categories");
  const rows = categories.map((_, row) => Float64Array.from({ length: width }, (_, i) => bytes.readInt16LE((row * width + i) * 2) * scale));
  return (vector) => {
    if (vector.length !== dims) throw new Error(`Expected ${dims} numbers, got ${vector.length}`);
    const scores = rows.map((row) => row.reduce((sum, weight, i) => sum + weight * (i < dims ? vector[i] : 1), 0));
    const top = Math.max(...scores);
    const best = scores.indexOf(top);
    return { category: categories[best], sure: 1 / scores.reduce((sum, score) => sum + Math.exp(score - top), 0) };
  };
}
