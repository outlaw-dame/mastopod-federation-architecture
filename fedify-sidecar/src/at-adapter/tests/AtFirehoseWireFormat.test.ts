import { describe, expect, it } from "vitest";
import { decodeFirst, encode } from "cborg";
import * as dagCbor from "@ipld/dag-cbor";
import { sha256 } from "multiformats/hashes/sha2";
import { CID } from "multiformats/cid";
import { encodeErrorFrame, encodeInfoFrame } from "../firehose/FirehoseControlFrames.js";
import { DefaultAtFirehoseDecoder, FirehoseDecodeError } from "../ingress/AtFirehoseDecoder.js";

describe("AT firehose wire format", () => {
  it("encodes the sidecar's own #info and error frames as concatenated CBOR header and payload maps", () => {
    const [infoHeader, infoRest] = decodeFirst(encodeInfoFrame("OutdatedCursor", "Requested cursor exceeded limit"));
    const [infoBody, infoTrailing] = decodeFirst(infoRest);
    expect(infoHeader).toEqual({ op: 1, t: "#info" });
    expect(infoBody).toEqual({ name: "OutdatedCursor", message: "Requested cursor exceeded limit" });
    expect(infoTrailing).toHaveLength(0);

    const [errorHeader, errorRest] = decodeFirst(encodeErrorFrame("FutureCursor"));
    const [errorBody, errorTrailing] = decodeFirst(errorRest);
    expect(errorHeader).toEqual({ op: -1 });
    expect(errorBody).toEqual({ error: "FutureCursor" });
    expect(errorTrailing).toHaveLength(0);

    // The strict ingress decoder accepts the #info frame as a control frame.
    expect(new DefaultAtFirehoseDecoder().decodeFull(encodeInfoFrame("OutdatedCursor"))).toEqual({
      header: { op: 1, t: "#info" },
      body: { name: "OutdatedCursor" },
    });
  });

  it("round-trips valid concatenated firehose frames through the strict decoder", () => {
    const decoder = new DefaultAtFirehoseDecoder();
    const frame = concatBytes(
      encode({ op: 1, t: "#commit" }),
      encode({
        seq: 101,
        repo: "did:plc:alice",
        rev: "3krev",
        ops: [],
      }),
    );

    expect(decoder.decodeHeader(frame)).toEqual({
      eventType: "#commit",
      seq: 101,
      did: "did:plc:alice",
    });
    expect(decoder.decodeFull(frame)).toEqual({
      header: { op: 1, t: "#commit" },
      body: {
        seq: 101,
        repo: "did:plc:alice",
        rev: "3krev",
        ops: [],
      },
    });
  });

  it("decodes CID-tagged payload fields from strict firehose frames", async () => {
    const decoder = new DefaultAtFirehoseDecoder();
    const commitCid = await dagCborCid({ type: "commit" });
    const prevDataCid = await dagCborCid({ type: "prevData" });
    const frame = concatBytes(
      encode({ op: 1, t: "#commit" }),
      dagCbor.encode({
        seq: 102,
        repo: "did:plc:alice",
        rev: "3krev",
        commit: commitCid,
        prevData: prevDataCid,
        ops: [],
      }),
    );

    const decoded = decoder.decodeFull(frame) as {
      header: Record<string, unknown>;
      body: Record<string, unknown>;
    };

    expect(decoded.header).toEqual({ op: 1, t: "#commit" });
    expect(decoded.body["commit"]).toBeInstanceOf(CID);
    expect((decoded.body["commit"] as CID).toString()).toBe(commitCid.toString());
    expect(decoded.body["prevData"]).toBeInstanceOf(CID);
    expect((decoded.body["prevData"] as CID).toString()).toBe(prevDataCid.toString());
  });

  it("rejects legacy array framing and trailing bytes as invalid firehose frames", () => {
    const decoder = new DefaultAtFirehoseDecoder();
    const legacyArrayFrame = encode([
      { op: 1, t: "#commit" },
      { seq: 101, repo: "did:plc:alice" },
    ]);
    const trailingBytesFrame = concatBytes(
      concatBytes(
        encode({ op: 1, t: "#commit" }),
        encode({ seq: 101, repo: "did:plc:alice" }),
      ),
      Uint8Array.from([0x00]),
    );

    expect(() => decoder.decodeHeader(legacyArrayFrame)).toThrow(FirehoseDecodeError);
    expect(() => decoder.decodeFull(legacyArrayFrame)).toThrow(FirehoseDecodeError);
    expect(() => decoder.decodeHeader(trailingBytesFrame)).toThrow(
      /trailing bytes after payload/i,
    );
    expect(() => decoder.decodeFull(trailingBytesFrame)).toThrow(
      /trailing bytes after payload/i,
    );
  });
});

function concatBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  const combined = new Uint8Array(left.length + right.length);
  combined.set(left, 0);
  combined.set(right, left.length);
  return combined;
}

async function dagCborCid(value: unknown): Promise<CID> {
  return CID.createV1(dagCbor.code, await sha256.digest(dagCbor.encode(value)));
}
