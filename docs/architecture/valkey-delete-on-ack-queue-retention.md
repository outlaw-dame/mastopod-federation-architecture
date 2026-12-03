# Valkey baseline and delete-on-ack work-queue retention

Status: implemented on branch `claude/project-thread-7icwjg`; draft. Supersedes the
Redis 8.2 `ACKED` approach of draft #150 and the Redis 8.2 image baseline of
draft #154 for the first-party stack. Addresses P0 #144 and #152.

## Why

`XADD ... MAXLEN ~` deletes the oldest entries whether or not a consumer group
has finished them, so pending and never-read jobs could be lost (#148 reproduced
it on Redis 7.4.12). Redis 8.2's `ACKED` trim option fixes that, but Valkey's
`XADD`/`XTRIM` do not implement it (Valkey 9.2 only adds `XACKDEL`/`XDELEX`), and
the project prefers open-source Valkey (BSD-3-Clause, Linux Foundation). Redis
7.4–7.8 images (`redis:7-alpine`) are RSALv2/SSPLv1 only.

## Design (portable: Redis >= 6.2 and every Valkey release)

1. **Bounded admission.** Every producer appends through one Lua script that
   checks `XLEN + count <= capacity` before `XADD`. A full stream refuses the
   write with `REDIS_STREAM_AT_CAPACITY`. HTTP ingress answers 503 with
   `Retry-After`; workers leave the source pending (no retry attempt spent).
   The fan-out script refuses a whole intent rather than writing part of it.
   Delayed promotion moves due work only while the ready stream has room.
2. **Delete-on-ack.** Each work stream has exactly one consumer group, so
   `XACK` and `XDEL` run in one script. `XLEN` equals backlog plus in-flight
   work. The queue refuses to start if a work stream has more than one group.
3. **History sweep.** At start and every 60 s, entries below a safe floor
   (min over groups of oldest pending ID and last-delivered-ID + 1) are removed
   with `XTRIM MINID ~ ... LIMIT`, cleaning history acknowledged by older builds.
4. **Dead letters are never trimmed.** A full DLQ refuses the write; every
   worker writes the DLQ entry before acknowledging the source, so the source
   stays pending instead of being lost.
5. **Ordering fixes.** Inbound and origin-reconcile now persist the DLQ entry
   or replacement before acknowledging; inbound unexpected errors go to the DLQ
   instead of being acknowledged silently.

`MAX_STREAM_LENGTH` / `STREAM_MAX_LEN` now mean admission capacity, not a trim
threshold. `MAX_DLQ_LENGTH` defaults to 100,000.

## Server baseline

First-party compose, Paper staging and CI use `valkey/valkey:9.1.4-alpine`
(staging pinned by digest) with AOF `everysec`, `noeviction` and an explicit
`maxmemory`. Third-party fixtures (Mastodon, Pixelfed, Misskey, Castopod) keep
their own Redis images. One CI job still runs legacy `MAXLEN` on Redis 7.2.4 to
keep the #144 evidence.

## Compatibility

- Commands: every command the sidecar, media pipeline and ActivityPods use
  (streams, sorted sets, hashes, `GETDEL`, `SCAN`, Lua with `cjson`, pub/sub,
  `DUMP`/`RESTORE`) exists in Valkey 9.1. Valkey reports `redis_version:7.2.4`
  for client compatibility and its real version as `valkey_version`.
- **Data files:** Valkey cannot load RDB/AOF files or `DUMP` payloads written
  by Redis CE 7.4 or later (Valkey docs: "CE 7.4 and later produce data files
  that are not compatible"). Existing Redis 8.2 volumes cannot be reused or
  replicated into Valkey. Start Valkey on a fresh volume, after draining the
  work streams, or copy keys logically. Treat the switch as one-way: Valkey 9
  writes RDB version 80, which Redis does not load.
- Rolling upgrade: old producers still using `MAXLEN` can trim work until every
  writer runs this build; deploy all sidecar and media instances together.

## Proofs

- `fedify-sidecar/scripts/proof-stream-delete-on-ack.ts` (production queue on a
  real server): capacity refusal, pending and unread survival under pressure,
  delete-on-ack, whole fan-out refusal, DLQ refusal without trimming, history
  sweep floor, second-group refusal. Runs on Valkey 9.1.4 and Redis 7.2.4.
- `media-pipeline-sidecar/scripts/proofStreamRetention.ts`: the same for media
  streams and atomic retry promotion.

Sources: https://valkey.io/commands/xtrim/ , https://valkey.io/commands/xackdel/ ,
https://valkey.io/topics/migration/ , https://redis.io/docs/latest/commands/xtrim/ ,
https://redis.io/legal/licenses/
