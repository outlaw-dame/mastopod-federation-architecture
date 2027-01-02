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

/**
 * Whether a vector looks like a harmful post: one row of weights per question (harm-classifier.json), each with a line
 * of its own, and over one line is enough. The vector is brought to length 1 first, as the ones it was taught with were.
 */
export function suspicion({ dims, questions } = JSON.parse(readFileSync(new URL("./harm-classifier.json", import.meta.url), "utf8"))) {
  const rows = Object.values(questions).map(({ scale, weights, cut }) => {
    const bytes = Buffer.from(weights, "base64");
    if (bytes.length !== (dims + 1) * 2 || !(scale > 0) || !Number.isFinite(cut)) throw new Error("The harm classifier's weights don't fit");
    return { cut, weights: Float64Array.from({ length: dims + 1 }, (_, i) => bytes.readInt16LE(i * 2) * scale) };
  });
  return (vector) => {
    if (vector.length !== dims) throw new Error(`Expected ${dims} numbers, got ${vector.length}`);
    const length = Math.hypot(...vector);
    return { suspect: rows.some(({ cut, weights }) => weights.reduce((sum, weight, i) => sum + weight * (i < dims ? vector[i] / length : 1), 0) >= cut) };
  };
}
