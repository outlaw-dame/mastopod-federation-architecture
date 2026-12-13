# Public label disclosure: deployment gate

Status: implementation and disposable qualification, not production activation.

The publication store, independent disclosure receipt store, current origin visibility authority and signing authority are distinct trust boundaries. A signature, public search index, reachable URL, or label creation does not establish disclosure consent.

## Receipt credentials

The disclosure reader needs HMGET on the single configured receipt key. The decision writer needs HMGET and the conditional receipt transaction (EVAL invoking HMGET, HEXISTS and HSET) on that same key. The writer is held only by independently authenticated policy code. The query/subscription process receives the read-only capability; the moderation publisher receives neither decision-writing credentials nor authority to manufacture origin visibility. A separate deployment administrator provisions credentials and verifies policy. Never use the default administrative connection for these processes.

The loopback integration test qualifies the minimal command/key restrictions using ephemeral Valkey users. ACL restrictions protect the reader and unrelated namespaces; **they do not make the trusted writer's HSET capability append-only**. The application CAS checks immutable receipt identity, but storage administrator compromise, direct writer misuse, and rollback need independent controls. Do not describe these records as WORM storage.

## Required before activation

- Provision durable separate receipt storage with no expiry or eviction and qualified persistence, backups and recovery. Verify an older restored snapshot cannot resurrect a revoked receipt. A missing tombstone in a rollback cannot be detected merely by reading a surviving allow record; production requires a trustworthy recovery/freshness fence.
- Configure separately scoped read/write credentials and network/TLS boundaries, validate them in the actual hosting environment without printing secrets, and keep decision-writer permissions out of public serving processes.
- Provide an authoritative origin reader that returns the exact subject and record CID where applicable, an authenticated origin identity, and a non-reused visibility epoch. Visibility must change atomically with the authoritative epoch. Search projections and anonymous fetches cannot substitute for this authority. Unknown, unavailable or changed origin evidence denies disclosure.
- Qualify page-level disclosure consistency and the publication/visibility boundary. A fresh per-label check alone is not an atomic snapshot of multiple independent origins. Already delivered public labels cannot be recalled from third-party consumers.
- Qualify production signing custody, generation rotation, revocation handling and operator-controlled activation. Existing records that cannot be admitted must not be skipped silently by cursor advancement.

No production endpoint, credentials, public stream or signup/PDS behavior is changed by this proof.
