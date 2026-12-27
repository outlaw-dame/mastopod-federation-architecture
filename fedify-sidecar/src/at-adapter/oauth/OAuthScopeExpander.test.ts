import { Secp256k1Keypair } from "@atproto/crypto";
import {
  MemoryBlockstore,
  Repo,
  WriteOpAction,
  getRecords,
} from "@atproto/repo";
import { describe, expect, it, vi } from "vitest";
import {
  LexiconResolutionError,
  OAuthScopeExpander,
} from "./OAuthScopeExpander.js";

const LEX_DID = "did:plc:lexiconpublisher";
const USER = "did:plc:user";

async function publisher(
  lexicons: Record<string, unknown>[],
  signer?: Secp256k1Keypair,
) {
  const keypair = await Secp256k1Keypair.create();
  const storage = new MemoryBlockstore();
  const repo = await Repo.create(
    storage,
    LEX_DID,
    signer ?? keypair,
    lexicons.map((record) => ({
      action: WriteOpAction.Create,
      collection: "com.atproto.lexicon.schema",
      rkey: record["id"] as string,
      record: { $type: "com.atproto.lexicon.schema", lexicon: 1, ...record },
    })),
  );
  const doc = {
    id: LEX_DID,
    verificationMethod: [
      {
        id: "#atproto",
        type: "Multikey",
        publicKeyMultibase: keypair.did().slice("did:key:".length),
      },
    ],
    service: [
      {
        id: "#atproto_pds",
        type: "AtprotoPersonalDataServer",
        serviceEndpoint: "https://pds.lex.example",
      },
    ],
  };
  const fetchImpl = vi.fn(async (url: string) => {
    const rkey = new URL(url).searchParams.get("rkey") as string;
    const chunks: Uint8Array[] = [];
    for await (const chunk of getRecords(storage, repo.cid, [
      { collection: "com.atproto.lexicon.schema", rkey },
    ])) {
      chunks.push(chunk);
    }
    return new Response(Buffer.concat(chunks), { status: 200 });
  });
  const expander = new OAuthScopeExpander({
    resolveDidDocument: async () => doc,
    resolveTxtRecords: async (name) =>
      name === "_lexicon.example.app" ? [[`did=${LEX_DID}`]] : [],
    fetchImpl: fetchImpl as never,
  });
  return { expander, fetchImpl };
}

const SPACE_TYPE = {
  id: "app.example.space",
  defs: {
    main: {
      type: "space",
      collections: ["app.example.post", "app.example.reaction"],
    },
  },
};
const PERMISSION_SET = {
  id: "app.example.basic",
  defs: {
    main: {
      type: "permission-set",
      permissions: [
        {
          type: "permission",
          resource: "repo",
          collection: ["app.example.post"],
        },
        // Outside the set's own namespace: dropped, as IncludeScope limits it.
        {
          type: "permission",
          resource: "repo",
          collection: ["app.bsky.feed.post"],
        },
      ],
    },
  },
};

describe("OAuthScopeExpander", () => {
  it("gives a bare space grant its type’s collections and writes the granting account for self", async () => {
    const { expander } = await publisher([SPACE_TYPE]);
    const scope = await expander.expand(
      "atproto space:app.example.space",
      USER,
    );
    expect(scope.split(" ")[0]).toBe("atproto");
    const space = scope.split(" ")[1] as string;
    expect(space).toContain("app.example.post");
    expect(space).toContain("app.example.reaction");
    expect(space).toContain(USER);
  });

  it("replaces a permission set with the permissions it lists in its own namespace", async () => {
    const { expander } = await publisher([PERMISSION_SET]);
    const scope = await expander.expand(
      "atproto include:app.example.basic",
      USER,
    );
    expect(scope).toContain("repo:app.example.post");
    expect(scope).not.toContain("app.bsky.feed.post");
    expect(scope).not.toContain("include:");
  });

  it("caches a resolved lexicon, and leaves a scope with no lexicon to resolve untouched", async () => {
    const { expander, fetchImpl } = await publisher([SPACE_TYPE]);
    await expander.expand("atproto space:app.example.space", USER);
    await expander.expand("atproto space:app.example.space", USER);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(await expander.expand("atproto transition:generic", USER)).toBe(
      "atproto transition:generic",
    );
  });

  it("refuses a lexicon not signed by its publisher, and a type it cannot find", async () => {
    const forger = await Secp256k1Keypair.create();
    const { expander } = await publisher([SPACE_TYPE], forger);
    await expect(
      expander.expand("atproto space:app.example.space", USER),
    ).rejects.toBeInstanceOf(LexiconResolutionError);
    await expect(
      expander.expand("atproto space:org.nowhere.space", USER),
    ).rejects.toBeInstanceOf(LexiconResolutionError);
  });
});
