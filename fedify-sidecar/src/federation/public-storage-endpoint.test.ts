import { describe, expect, it } from "vitest";
import { resolvePublicStorageEndpoint } from "./public-storage-endpoint.js";

describe("resolvePublicStorageEndpoint", () => {
  it("never publishes a private backend address", () => {
    for (const internal of [
      "http://pod-backend.railway.internal:3000",
      "http://activitypods:3000",
      "http://localhost:3000",
      "http://127.0.0.1:8793",
      "https://10.0.0.5",
      "https://pods.svc.cluster.local",
      "https://activitypods",
    ]) {
      expect(resolvePublicStorageEndpoint(internal, undefined)).toBeNull();
    }
  });

  it("uses a public https backend URL as is", () => {
    expect(resolvePublicStorageEndpoint("https://pods.example.org/", undefined)).toBe("https://pods.example.org");
  });

  it("prefers the configured public URL and refuses non-https values", () => {
    expect(resolvePublicStorageEndpoint("http://pod-backend.railway.internal:3000", "https://pods.example.org"))
      .toBe("https://pods.example.org");
    expect(resolvePublicStorageEndpoint("http://pod-backend.railway.internal:3000", "http://pods.example.org"))
      .toBeNull();
    expect(resolvePublicStorageEndpoint(undefined, "https://user:pw@pods.example.org")).toBeNull();
  });
});
