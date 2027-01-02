import { describe, expect, it } from "vitest";
import { resolveMemoryApWebhookConfig } from "../memory-ap-webhook-config.js";

const SECRET = "a".repeat(32);

describe("Memory AP webhook forwarding config", () => {
  it("stays off, silently, when no webhook URL is set", () => {
    expect(resolveMemoryApWebhookConfig({ AP_BRIDGE_SECRET: SECRET })).toEqual({ enabled: false, reason: null });
    expect(resolveMemoryApWebhookConfig({ MEMORY_AP_WEBHOOK_URL: "  ", AP_BRIDGE_SECRET: SECRET }))
      .toEqual({ enabled: false, reason: null });
  });

  it("never forwards without a secret, or with one shorter than 32 characters", () => {
    const url = "https://memory.example/ap/webhook/ingress";
    expect(resolveMemoryApWebhookConfig({ MEMORY_AP_WEBHOOK_URL: url })).toEqual({
      enabled: false,
      reason: "AP_BRIDGE_SECRET is not set",
    });
    expect(resolveMemoryApWebhookConfig({ MEMORY_AP_WEBHOOK_URL: url, AP_BRIDGE_SECRET: "" }).enabled).toBe(false);
    expect(resolveMemoryApWebhookConfig({ MEMORY_AP_WEBHOOK_URL: url, AP_BRIDGE_SECRET: "change-me-ap-secret" }))
      .toEqual({ enabled: false, reason: "AP_BRIDGE_SECRET is shorter than 32 characters" });
    expect(resolveMemoryApWebhookConfig({ MEMORY_AP_WEBHOOK_URL: url, AP_BRIDGE_SECRET: `${" ".repeat(20)}short` }).enabled)
      .toBe(false);
    expect(resolveMemoryApWebhookConfig({ MEMORY_AP_WEBHOOK_URL: url, AP_BRIDGE_SECRET: SECRET })).toEqual({
      enabled: true,
      url,
      secret: SECRET,
    });
  });

  it("requires https, except plain http to *.railway.internal, localhost or loopback", () => {
    const enabled = (url: string) =>
      resolveMemoryApWebhookConfig({ MEMORY_AP_WEBHOOK_URL: url, AP_BRIDGE_SECRET: SECRET }).enabled;
    expect(enabled("https://memory.example/ap/webhook/ingress")).toBe(true);
    expect(enabled("http://memory-api.railway.internal:8794/ap/webhook/ingress")).toBe(true);
    expect(enabled("http://localhost:8794/ap/webhook/ingress")).toBe(true);
    expect(enabled("http://127.0.0.1:8794/ap/webhook/ingress")).toBe(true);
    expect(enabled("http://[::1]:8794/ap/webhook/ingress")).toBe(true);

    expect(enabled("http://memory.example/ap/webhook/ingress")).toBe(false);
    expect(enabled("http://203.0.113.5/ap/webhook/ingress")).toBe(false);
    expect(enabled("http://railway.internal.evil.example/x")).toBe(false);
    expect(enabled("http://api:8794/ap/webhook/ingress")).toBe(false);
    expect(enabled("ftp://memory.example/x")).toBe(false);
    expect(enabled("not a url")).toBe(false);
    expect(enabled("https://user:pass@memory.example/x")).toBe(false);
  });
});
