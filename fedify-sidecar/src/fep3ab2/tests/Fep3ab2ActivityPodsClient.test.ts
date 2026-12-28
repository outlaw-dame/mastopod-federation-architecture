import { describe, expect, it } from "vitest";
import { Fep3ab2ActivityPodsClient } from "../Fep3ab2ActivityPodsClient.js";

function clientRecording(bodies: unknown[]) {
  const request = async (_url: string, options: { body: string }) => {
    bodies.push(JSON.parse(options.body));
    return { statusCode: 200, body: { text: async () => '{"principal":"https://pod.example/alice"}' } };
  };
  return new Fep3ab2ActivityPodsClient(
    { activityPodsBaseUrl: "https://pod.example", bearerToken: "internal" },
    request as never,
  );
}

describe("Fep3ab2ActivityPodsClient.resolvePrincipal", () => {
  it("resolves a server-side caller that sends only its token, leaving out the headers it didn't send", async () => {
    const bodies: unknown[] = [];
    const resolved = await clientRecording(bodies).resolvePrincipal({ authorization: "Bearer token" });
    expect(resolved.principal).toBe("https://pod.example/alice");
    expect(bodies).toEqual([{ authorization: "Bearer token" }]);
  });

  it("forwards every header a browser sends", async () => {
    const context = {
      authorization: "Bearer token",
      cookie: "ap_stream_ticket=abc",
      origin: "https://app.example",
      userAgent: "Browser",
      xForwardedFor: "203.0.113.44",
    };
    const bodies: unknown[] = [];
    await clientRecording(bodies).resolvePrincipal(context);
    expect(bodies).toEqual([context]);
  });

  it("forwards a stream request's DPoP proof, method and public address", async () => {
    const context = {
      authorization: "DPoP token",
      dpop: "proof",
      method: "POST",
      url: "https://sidecar.example/streaming/control",
    };
    const bodies: unknown[] = [];
    await clientRecording(bodies).resolvePrincipal(context);
    expect(bodies).toEqual([context]);
  });
});
