# Inactive managed conversation nested Add / scoped Remove and durable queue proof

This is a proof-only fixture, part of #637. No production caller, provider receipt, new signer, queue, route, delivery, activation or deployment. It does not depend on changing any current queue source. The hypothetical managed collection `root/context/managed-history` is distinct from the existing ordinary FEP-f228 direct-Create history `root/context/history`; the latter must remain unchanged. Current provider bootstrap ledger/scope identifiers need a separately gated migration and real collection/ACL/epoch qualification before activation, not an implicit reinterpretation of existing history.

## Authority and exact nested-byte finding

The current [FEP-171b §Containers, Authentication](https://fep.swf.pub/fep/171b/fep-171b.html) specifies an owner-attributed chronological OrderedCollection of Add activities, each carrying the approved inner activity. The Add target must be a partial object naming the collection, its type and owner. Cross-origin embedded author activities need independently verified integrity proof or authoritative origin retrieval, in addition to authenticated owner authority. The proposal does not explicitly mandate an outer Add JCS proof; authenticated owner HTTP delivery/owner-origin retrieval and portable owner proof for relay/replay are separate qualifications. The current [FEP-171b moderation section](https://fep.swf.pub/fep/171b/fep-171b.html#moderation) describes owner Add(Delete(post)), notes its ownership problem, and proposes a future Remove form. This fixture deliberately uses an owner-local Remove with exact target and admitted post identity, never a global Delete of another author's object. It is a safety extension, not claimed as current FEP moderation wire conformance; actual peer acceptance is still required.

The fixture uses two disposable Ed25519 pairs with independent owner and remote author identities. Fixture-only raw [W3C JCS](https://www.w3.org/TR/vc-di-eddsa/#eddsa-jcs-2022) signatures are verified independently over the exact canonical nested original and exact raw outer owner Add, and by pinned Fedify 2.4.7 `verifyObject` for both. Raw Add parse/serialization via `Add.fromJsonLd(raw).toJsonLd()` preserves the complete signed JSON map, exact inner and outer proof, and target. Crucially, constructing a new typed Add from the verified child and native `signObject(parsedAdd, ownerKey)` can reserialize and invalidate the strict inner JCS even when the resulting outer Fedify proof verifies. Therefore neither typed reconstruction nor ordinary outer native signing is a qualified managed emission path. Require immutable raw wrapper and no pre-sign normalization. Existing provider root-Create signer cannot authorize arbitrary Add maps; stored Add/owner key authority and real provider outbox/HTTP signer/remote consumer still require a separately gated proof. The fixture signer is not a proposed alternate production signer.

Actual negatives include owner re-signing tampered remote content, genuine both-layer signatures with wrong managed context/parent/audience, genuine owner-signed target pointing at old f228 history, modified outer/target owner, and scoped Remove wrong target/owner/object or Delete. Cryptographic success alone does not authorize a mismatched scope. Original remote content, identity and signature survive the Remove.

## Actual isolated Valkey AOF evidence

Verified local build: upstream Valkey 9.1.5, tag commit `0c5bff54799b795a4c8c960a93a54febaa907ed2`, x86_64 libc build, no hosted infrastructure. Fixture starts Valkey on random loopback port in a brand-new temporary AOF directory with `appendonly yes`, `appendfsync always`, no snapshots, and removes it after tests. Use real public `RedisStreamsQueue` wrapper, existing Brotli payload codec, existing atomic fanout intent idempotency. Actual first-start uses the fresh declaration only for the proven new directory; flag removed and permanent migration sentinel verified on each later process. No active deployment is changed. Not a guarantee for shared staging, replication, different broker versions, or fsync=everysec/power loss.

Four actual SIGKILL/restarts and new queue consumers:

1. Aborted local receipt-only attempt: original inner inbound remains pending and no Add intent; after broker replacement recovered exact original and same stream identity.
2. Raw owner Add outbox intent persisted and consumed but not ACKed: broker replacement recovers exact same intent ID, Add ID, original nested proof and full owner wrapper. Existing compressed stream stores only the single activity field, no second full witness body. Inbound remains pending until durable handoff.
3. Atomic existing fanout enqueues one stable outbound job; identical retry is refused as already enqueued. Durable intent marker exists before inbound/intent ACK and deletion. After pending outbound broker replacement, same stream/job/Add ID and exact original wrapper SHA-256 recover; independently verify both original signatures. No second work record after duplicate attempt.
4. Separate owner-local Remove is deterministically identified, enqueued once, survives broker replacement and verifies exactly against the existing owner key, admitted post and same target. Stream chronology follows Add; the remote original is unmodified and no Delete operation is emitted.

These are actual queue/serializer tests, not real provider atomic receipt + outbox transaction, managed collection chronological readback, user consent/UI, external network delivery, or end-to-end peer acceptance. The fixture's expected scope and ACK gate are explicit test decisions, not production authorization. Existing transient intent/outbound copy during durable handoff belongs to current queue design; no new persisted full witness body or parallel queue is introduced.

Run explicitly with a disposable Valkey 9.1.5 binary:

```sh
cd fedify-sidecar
MANAGED_FIXTURE_VALKEY_SERVER=/path/to/valkey-server node --import tsx --test src/delivery/tests/ManagedAddNestedAofProof.ts
```

Actual local result: 2/2 native Node test cases, many positive/negative checks including four AOF restarts. Explicit proof-only fixture requires genuine binary and does not silently substitute a mock. The dedicated read-only PR proof workflow checks out/builds exact upstream 9.1.5 source, verifies binary version, and reruns the actual fixture. It requires a controlled child PID for four SIGKILL transitions; the ordinary shared CI service or an unqualified killed container CLI is not a substitute. The pinned source build is test-only, with no cached binary or runtime dependency additions. Full sidecar TypeScript separately.

Remaining: reconcile provider explicit managed URI (no historical rewrite), independently verify remote original current key/owner scope and atomic same-commit receipt, provider exact stored Add/outbox authority and nested raw signer, then real managed source-to-owner-to-peer/Add/Remove lifecycle and staging permission gate. Preserve current ordinary f228 and native microblogging paths.

## Bounded recovery fixture cleanup

The read deadline cancels a pending native queue iterator by disconnecting its dedicated fixture consumer **before** awaiting iterator cleanup. The real Valkey empty-stream regression verifies bounded timeout/cleanup and an independent inspector `PONG`; the prior four restart assertions remain unchanged. This changes only the disposable proof, not any runtime consumer or timeout policy.
