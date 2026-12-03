# PostgREST evaluation roadmap — optional PostgreSQL API projection

**Status:** proposed / nonactivated; no service deployed by this document. **Not a production-release prerequisite.** The signup fuse and independent immutable authorization witness gates remain CLOSED until independently certified.

## Decision and scope

Evaluate [PostgREST](https://postgrest.org/) (open-source PostgreSQL-to-REST server) as an *optional, restricted API projection* for selected PostgreSQL-owned, non-secret data. This is **not** a replacement for the PostgreSQL control plane, the provider-owned ActivityPods/SemApps account authority, Entryway's PostgreSQL route store, Solid-OIDC/SAI, or the independent WORM authorization witness. Do not install a REST gateway merely to demonstrate that PostgreSQL integration exists.

The existing ActivityPods provider retains canonical WebID/Pod, ActivityPub, managed ATProto identity/repository and policy authority. The Entryway remains the app-mediated provisioning coordinator and stores routing metadata. Existing PostgreSQL account-lifecycle and OAuth/SAI candidates must not be activated or migrated by this proposal. Consult `ARCHITECTURE-BASELINE.md`, `fedify-sidecar/docs/entryway/README.md`, and the ActivityPods repository's `docs/activitypods-postgres-account-lifecycle-candidate.md` and `docs/paper-independent-worm-custody-acceptance.md`.

## Candidate workloads (in evaluation order)

1. **Read-only, bounded API projections:** explicitly approved application metadata, account/profile projections with proven current read authorization, and operational read-only summaries. No private account material without an end-to-end revocation-fresh authorization proof.
2. **Groups control-plane queries:** only after the PostgreSQL group authority is established and provider-scoped membership and moderation policy are enforced. Exposing membership is *not* implied by the existence of an SQL group table.
3. **User-managed preferences/lists:** only after authoritative ownership, consent, deletion, synchronization and data classification are documented. No direct writes in the first two phases.
4. **Restricted administrative reporting:** distinct operator authentication, separate roles and audited access, never public exposure.

**Excluded by default:** signup, provider account creation, migration/cutover, session issuance, token/refresh-token inspection, SAI/OAuth grant or revocation mutation, authorization generation/witness recovery, signed-PDS write admission, private keys, sensitive identity bindings, and direct Pod/LDP/WebACL/RDF writes. PostgREST is never permitted to bypass provider-owned enforcement or claim that a cached authorization is current.

## Phased plan and exit criteria

### PGREST-0 — design and threat-model review (no runtime)

- Inventory ownership of each proposed relation and every owner/grant/moderation predicate, including external Solid/SAI policy dependencies. Classify personal/private/public data and provenance.
- Select one bounded **read-only** use case with a concrete benefit over the existing internal service. Freeze the request/response, tenant/provider-scoping, pagination, maximum result counts, authorization-freshness and denial contract.
- Review URL/endpoint exposure, SQL injection surfaces through RPC and views, role impersonation, RLS bypass, cross-provider IDOR, information leaks from timing/count/aggregates, privileges, and schema migration drift.
- Record current workload baseline and DB pool budget across provider, Entryway, sidecar and workers. No additional database owner.

**Exit:** approved threat model, ownership matrix, benchmark workload and rollback criteria. Failure means do not proceed.

### PGREST-1 — isolated prototype (disposable only)

- Run an independently pinned PostgREST release in a private network, with a *dedicated* exposed `paper_api` schema containing only reviewed views/functions. Put canonical SQL tables in unexposed private schemas. No public anonymous role; no broad table grants.
- Use a distinct LOGIN role without superuser, BYPASSRLS, ownership of protected tables, or DDL rights. Grant only exact `USAGE`/read/`EXECUTE` privileges as needed. Set secure `search_path`, default privilege revocations, and audited schema migration procedure.
- Enforce provider/tenant isolation using actual PostgreSQL RLS and/or narrowly scoped `SECURITY INVOKER` objects. Review all `SECURITY DEFINER` functions and view-owner bypass risk explicitly; don't assume views automatically inherit the caller's RLS context. Derive trusted identity context exclusively from a verified gateway/auth boundary, never arbitrary client headers or writable session variables.
- Keep PostgREST internal behind the existing authenticated gateway. A valid JWT alone is **not** sufficient when grants may be revoked after issuance: implement a fail-closed fresh authorization check at the provider/control-plane boundary before any private result leaves the system, including cross-replica and post-response assembly races, or restrict this pilot to demonstrably public non-sensitive data.
- Require TLS and verified upstream/database certificates where applicable; sanitize logs/diagnostics, avoid secrets in URLs and access logs, rate-limit upstream and bound query cost, pagination and statement timeouts. No raw SQL or generic write RPC.
- Include a negative-control test that attempts unauthorized cross-provider, cross-user and revoked access, plus schema-cache invalidation during migrations.

**Exit:** reproducible isolated tests proving each invariant. This phase never enables production.

### PGREST-2 — quantitative comparison and failure tests

- Compare the *same workload* against existing node-postgres/Moleculer endpoints under 1/2/4/8-replica conditions, including representative cold/warm caches and appropriate dataset sizes.
- Record p50/p95/p99 latency, throughput, peak RSS/CPU, connection-pool wait/exhaustion, active/idle SQL connections, SQL time/query counts, lock waits, WAL, schema-cache freshness, tenant isolation, and per-request cost.
- Fault-inject database restart/failover, expired/revoked auth, stale read replicas, upstream disconnects, gateway retries, malformed input, schema changes and overload. Require bounded retries only for safe idempotent reads; never replay uncertain stateful mutations.
- Check that the new pool does not exhaust the provider/Entryway/sidecar connection budget and that the extra runtime's operational cost is justified. No parallel competing account controller, duplicate cache authority or drift.

**Exit:** independently repeatable measurements showing material full-stack benefit and *no authorization/recovery regression*. Otherwise reject or retain as a nonactivated experiment.

### PGREST-3 — optional feature-gated adoption

- Require security review, tests on exact merge head, documented rollback, observability, runbooks, schema/role migration and negative multi-replica staging acceptance.
- Enable only approved read surfaces behind a configuration flag, starting with private-network staging. Keep canonical mutations on the existing provider/Entryway services.
- Observe and compare with baseline; switch off the flag and roll back safely on any staleness, authorization, tenant-isolation, availability or tail-latency regression.
- Expand to writes only under a separate explicit RFC, with proven transactional authority and current owner consent. Do **not** infer write permission from read-stage acceptance.

## Dependency relationship to production gates

PostgREST evaluation can run in parallel **after** the appropriate authorization and schema design evidence exists; it must **not** block or silently alter the current production-critical sequence: independent Storj-compatible immutable witness qualification; live epoch/high-water and revocation recovery evidence; PostgreSQL/Jena/Redis/ATProto cross-store recovery; owner-consented positive unified signup; two-account/multi-replica acceptance; and explicit release authorization. None of these gates can be satisfied by PostgREST.

## Official references

- https://postgrest.org/en/stable/references/auth.html
- https://postgrest.org/en/stable/explanations/db_authz.html
- https://postgrest.org/en/stable/references/schema_cache.html
- https://www.postgresql.org/docs/current/ddl-rowsecurity.html
- https://www.postgresql.org/docs/current/sql-createview.html
