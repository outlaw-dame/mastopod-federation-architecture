/** Who reacted on both networks because Bridgy carried their reaction over. Shapes as the AppView and Mastodon answer. */
import { describe, expect, it, vi } from "vitest";
import { BridgedReactions, ListRefused, isBridgedFromFediverse, nextPage } from "./BridgedReactions.js";

const AT = `at://did:plc:${"c".repeat(24)}/app.bsky.feed.post/3kabc`;
const AP = "https://m.example/users/ada/statuses/11";
const API = "https://m.example/api/v1/statuses/11";
const label = (did: string, extra = {}) => ({ val: "bridged-from-bridgy-fed-activitypub", src: did, ...extra });
const cy = { did: "did:plc:cy", handle: "cy.other.example.ap.brid.gy" };
/** Bridged too, with a handle of their own. */
const dee = { did: "did:plc:dee", handle: "dee.example", labels: [label("did:plc:dee")] };
const eli = { did: "did:plc:eli", handle: "eli.bsky.social", labels: [] };
const bridged = { acct: "eli.bsky.social@bsky.brid.gy" };
const other = { acct: "cy@other.example" };

function setup(at: Record<string, unknown>, ap: Record<string, { body: unknown; next?: string } | undefined>) {
  const store = new Map<string, string>();
  const appView = vi.fn(async (method: string, params: Record<string, string | string[]>) => {
    const answer = at[`${method.split(".").pop()}${params["cursor"] ?? ""}`];
    if (!answer) throw new Error("503");
    return answer;
  });
  const getList = vi.fn(async (url: string) => {
    const answer = ap[url];
    if (!answer) throw new Error("404");
    return { body: answer.body, next: answer.next ?? null };
  });
  const cache = { get: async (key: string) => store.get(key) ?? null, set: async (key: string, value: string) => { store.set(key, value); return "OK"; } };
  return { reader: new BridgedReactions({ appView, getList, cache }), appView, getList };
}

const reacted = {
  getLikes: { likes: [{ actor: cy }, { actor: eli }], cursor: "2" }, getLikes2: { likes: [{ actor: dee }] },
  getRepostedBy: { repostedBy: [cy, eli] },
  getPostThread: { thread: { replies: [{ post: { author: cy } }, { post: { author: eli } }] } },
};

describe("reactions that Bridgy carried over", () => {
  it("are found on both sides, over several pages, and kept", async () => {
    const more = `${API}/favourited_by?limit=80&max_id=5`;
    const { reader, appView } = setup(reacted, {
      [`${API}/favourited_by?limit=80`]: { body: [other, bridged], next: more }, [more]: { body: [bridged] },
      [`${API}/reblogged_by?limit=80`]: { body: [other], next: "https://elsewhere.example/more" },
      [`${API}/context`]: { body: { descendants: [{ in_reply_to_id: "11", account: bridged }, { in_reply_to_id: "12", account: bridged }, { in_reply_to_id: "11", account: other }] } },
    });
    const found = { likes: 4, shares: 1, replies: 2 };
    expect(await reader.read(AT, AP)).toEqual(found);
    const asked = appView.mock.calls.length;
    expect(await reader.read(AT, AP)).toEqual(found);
    expect(appView).toHaveBeenCalledTimes(asked);
  });

  it("are taken from ATProto alone where a server lists nobody, and for Bridgy's copy of an ATProto post", async () => {
    expect(await setup(reacted, {}).reader.read(AT, AP)).toEqual({ likes: 2, shares: 1, replies: 1 });
    for (const uri of ["https://misskey.example/notes/abc", `https://bsky.brid.gy/convert/ap/${AT}`]) {
      const { reader, getList } = setup(reacted, {});
      expect(await reader.read(AT, uri)).toEqual({ likes: 2, shares: 1, replies: 1 });
      expect(getList).not.toHaveBeenCalled();
    }
  });

  it("are unknown, not none, when ATProto doesn't answer, and are asked for again", async () => {
    const { reader, appView } = setup({ ...reacted, getLikes: undefined }, {});
    expect(await reader.read(AT, AP)).toEqual({ likes: null, shares: 1, replies: 1 });
    const asked = appView.mock.calls.length;
    await reader.read(AT, AP);
    expect(appView.mock.calls.length).toBeGreaterThan(asked);
  });

  it("are unknown too when the post's server was asked enough for now", async () => {
    const { reader, getList } = setup(reacted, {});
    getList.mockRejectedValue(new ListRefused("m.example"));
    expect(await reader.read(AT, AP)).toEqual({ likes: null, shares: null, replies: null });
  });

  it("are told by the bridge's handles and an account's own label only", () => {
    expect([cy, dee, eli, { ...eli, labels: [label("did:plc:someone")] }, { ...dee, labels: [label("did:plc:dee", { neg: true })] }, null].map(isBridgedFromFediverse))
      .toEqual([true, true, false, false, false, false]);
  });

  it("reads where a list goes on from the Link header", () => {
    expect(nextPage(`<${API}/favourited_by?limit=80&max_id=5>; rel="next", <${API}/favourited_by?since_id=9>; rel="prev"`)).toBe(`${API}/favourited_by?limit=80&max_id=5`);
    expect(nextPage(`<${API}/favourited_by?since_id=9>; rel="prev"`)).toBeNull();
    expect(nextPage("")).toBeNull();
  });
});
