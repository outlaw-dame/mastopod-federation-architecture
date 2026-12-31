import { describe, expect, it, vi } from "vitest";
import type { ApReader } from "./AccountConsent.js";
import { accountAddress, selfLink } from "./AccountAddress.js";
import { AccountProfiles } from "./AccountProfiles.js";

const ALICE = "https://pod.example/alice";
const LOOK = "https://alice.com/.well-known/webfinger?resource=acct%3Aalice%40alice.com";
const jrd = (href = ALICE, subject = "acct:alice@alice.com") => ({ subject, links: [{ rel: "self", type: "application/activity+json", href }] });
const actor = (extra: Record<string, unknown> = {}) => ({ id: ALICE, type: "Person", preferredUsername: "alice", ...extra });

function reader(documents: Record<string, unknown>): ApReader & { fetch: ReturnType<typeof vi.fn> } {
  return {
    fetch: vi.fn(async ({ url }: { url: string }) =>
      url in documents ? { ok: true as const, body: documents[url], finalUrl: url } : { ok: false as const, status: 404, reason: "remote-status" }),
  };
}

describe("the address of a fediverse account", () => {
  it("is on the actor's own server, without another fetch, when the actor states no other", async () => {
    const ap = reader({});
    expect(await accountAddress(actor(), ALICE, ap)).toBe("@alice@pod.example");
    expect(await accountAddress(actor({ webfinger: "alice@pod.example" }), ALICE, ap)).toBe("@alice@pod.example");
    expect(await accountAddress({ id: ALICE }, ALICE, ap)).toBeNull();
    expect(ap.fetch).not.toHaveBeenCalled();
  });

  it("is on the person's own domain when that domain names the account too", async () => {
    for (const stated of ["alice@alice.com", "acct:alice@Alice.com"]) {
      expect(await accountAddress(actor({ webfinger: stated }), ALICE, reader({ [LOOK]: jrd() }))).toBe("@alice@alice.com");
    }
    const written = actor({ "https://purl.archive.org/socialweb/webfinger#webfinger": [{ "@value": "alice@alice.com" }] });
    expect(await accountAddress(written, ALICE, reader({ [LOOK]: jrd() }))).toBe("@alice@alice.com");
  });

  it("does not believe an actor whose domain says something else", async () => {
    const stating = actor({ webfinger: "alice@alice.com" });
    for (const documents of [
      {},
      { [LOOK]: jrd("https://else.example/alice") },
      { [LOOK]: jrd(ALICE, "acct:alice@pod.example") },
      { [LOOK]: "<html>" },
    ]) {
      expect(await accountAddress(stating, ALICE, reader(documents))).toBe("@alice@pod.example");
    }
    const down: ApReader = { fetch: async () => { throw new Error("no route"); } };
    expect(await accountAddress(stating, ALICE, down)).toBe("@alice@pod.example");
    expect(await accountAddress(actor({ webfinger: "alice@localhost" }), ALICE, reader({}))).toBe("@alice@pod.example");
  });

  it("shows in a listed account's profile", async () => {
    const ap = reader({ [ALICE]: actor({ webfinger: "alice@alice.com" }), [LOOK]: jrd() });
    const cache = { get: async () => null, set: async () => "OK" };
    const [answer] = await new AccountProfiles({ ap, appView: async () => ({ profiles: [] }), cache }).read([ALICE]);
    expect(answer).toMatchObject({ ok: true, profile: { id: ALICE, handle: "@alice@alice.com" } });
  });

  it("reads the actor out of a WebFinger answer, over https only", () => {
    expect(selfLink(jrd())).toBe(ALICE);
    expect(selfLink(jrd("http://pod.example/alice"))).toBeNull();
    expect(selfLink(null)).toBeNull();
  });
});
