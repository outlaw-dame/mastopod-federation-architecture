# ATProto External Mode (retired)

Linking an outside ATProto account (a Bluesky or other-PDS account whose repo
stays on that PDS, with this sidecar proxying writes and reads through a stored
upstream session) is retired. ATProto accounts are now only created fresh in
the pod or migrated in.

The external write/read gateways, the external PDS client, the encrypted
upstream session store and the `EXTERNAL_AT_SESSION_KEY_HEX` /
`EXTERNAL_AT_SESSION_TTL_SECONDS` settings have been removed.

## Bindings that are still external

Identity bindings created by the old linking flow keep `atprotoSource:
'external'` and/or `atprotoManaged: false` until the backend's one-shot detach
turns them back into local managed bindings. Until then the sidecar recognises
them with `isExternalAtprotoBinding` (`src/at-adapter/identity/ExternalAccountMode.ts`)
and fails closed:

| Surface | Behaviour for a still-external binding |
| --- | --- |
| `com.atproto.server.createSession` | `400 InvalidRequest` "Linked accounts are no longer supported; migrate the account into this server" (only after the pod password checks out; a wrong password stays the generic `401 AuthRequired`) |
| `com.atproto.server.refreshSession` | same `400`; the presented refresh token is revoked |
| `com.atproto.repo.createRecord` / `putRecord` / `deleteRecord`, `uploadBlob` | same `400`; nothing is written locally |
| `com.atproto.repo.getRecord` / `listRecords` / `describeRepo`, `com.atproto.sync.getRepo` / `getLatestCommit` | `404 RepoNotFound`, exactly as for any repo this server does not host |
| `POST /api/internal/atproto/session` | `403`, no token minted |

Verified external firehose ingest and `HttpAtIdentityResolver` (resolving other
people's DIDs and handles) are normal ATProto and unaffected.

## Cleaning up old upstream sessions

The removed session store kept encrypted upstream sessions under
`at:external:session:<local-jti>`. Nothing reads them any more. To remove them:

```sh
npm run maintenance:purge-external-at-sessions              # dry run, counts only
npm run maintenance:purge-external-at-sessions -- --confirm # deletes (SCAN + UNLINK)
```

The script reads `REDIS_URL` like the sidecar does.
