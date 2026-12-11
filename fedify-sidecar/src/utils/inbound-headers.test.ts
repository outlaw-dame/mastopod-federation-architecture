import { describe, expect, it } from "vitest";
import { normalizeHeaders } from "./inbound-headers.js";

describe("normalizeHeaders", () => {
  it("lower-cases names, takes the first of repeated values", () => {
    expect(normalizeHeaders({ Host: "a.example", Accept: ["x", "y"], n: 1 })).toEqual({ host: "a.example", accept: "x" });
  });

  it("drops the sidecar's internal envelope markers, whatever their case", () => {
    expect(normalizeHeaders({
      "X-Origin-Reconciliation": "true",
      "x-backfill-source": "context",
      "X-Sidecar-Benchmark": "1",
      signature: "keyId=...",
    })).toEqual({ signature: "keyId=..." });
  });
});
