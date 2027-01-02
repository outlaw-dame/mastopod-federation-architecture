import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { redpandaPartitionKey } from "../redpanda-producer.js";

const ACTOR = "https://remote.example/users/alice";
const NOTE = "https://other.example/notes/1";
const ANNOUNCE_ID = "https://remote.example/users/alice/statuses/9/activity";
const boostKey = createHash("sha256").update(ACTOR).update("::").update(NOTE).digest("hex");

describe("Redpanda partition key", () => {
  it("keys an Announce by sha256(actor::object)", () => {
    expect(redpandaPartitionKey({ type: "Announce", id: ANNOUNCE_ID, actor: ACTOR, object: NOTE })).toBe(boostKey);
    expect(redpandaPartitionKey({ type: "Announce", actor: { id: ACTOR }, object: { id: NOTE } })).toBe(boostKey);
  });

  it("gives an Undo of an inline Announce the Announce's own key, so it follows the boost", () => {
    const undo = {
      type: "Undo", id: `${ANNOUNCE_ID}#undo`, actor: ACTOR,
      object: { type: "Announce", id: ANNOUNCE_ID, actor: ACTOR, object: NOTE },
    };
    expect(redpandaPartitionKey(undo)).toBe(boostKey);
    // The Undo's actor stands in when the inline Announce leaves its actor out.
    expect(redpandaPartitionKey({ ...undo, object: { type: "Announce", id: ANNOUNCE_ID, object: { id: NOTE } } }))
      .toBe(boostKey);
  });

  it("keeps the actor key for an Undo that names its Announce by id only, and for other Undos", () => {
    expect(redpandaPartitionKey({ type: "Undo", actor: ACTOR, object: ANNOUNCE_ID })).toBe(ACTOR);
    expect(redpandaPartitionKey({ type: "Undo", actor: ACTOR, object: { type: "Like", id: "x", object: NOTE } }))
      .toBe(ACTOR);
    expect(redpandaPartitionKey({ type: "Undo", actor: ACTOR, object: { type: "Announce", id: ANNOUNCE_ID } }))
      .toBe(ACTOR);
  });

  it("keys everything else by actor, then id", () => {
    expect(redpandaPartitionKey({ type: "Create", actor: { id: ACTOR }, object: NOTE })).toBe(ACTOR);
    expect(redpandaPartitionKey({ type: "Delete", id: "https://remote.example/d/1" })).toBe("https://remote.example/d/1");
  });
});
