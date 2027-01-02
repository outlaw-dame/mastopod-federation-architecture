# External ActivityPub implementation coverage

This inventory distinguishes executable federation proof from deployment research. A target is only marked covered when the CI lane runs both the native ActivityPods delivery path and the external Fedify-sidecar path, observes a durable remote follow, and (for the external path) records the successful ActivityPods signing API result.

The lanes run ActivityPods itself at the commit pinned in `ACTIVITYPODS_SHA` in `activitypub-real-multi-implementation-federation.yml` and `activitypub-real-two-mode-federation.yml`, with no patch applied on top. That pin follows ActivityPods `master` (activity-pods#569 and later); the earlier lanes ran a fixed August candidate with a key patch, so a result from before December 2026 says nothing about `master`.

| Target | Fixture authority | Durable proof | Status |
| --- | --- | --- | --- |
| Mastodon | `ghcr.io/mastodon/mastodon:v4.5.8` | `follows` row in Mastodon's PostgreSQL database | Covered: native and sidecar |
| Akkoma | source tag `v3.18.1`, commit `792385f4ac1e258c21a3a900342c4ded14db1727` | accepted `following_relationships` row in Akkoma's PostgreSQL database | Covered: native and sidecar |
| GoToSocial | `superseriousbusiness/gotosocial:0.21.3` | `follows` row in GoToSocial's SQLite database | Covered: native and sidecar (GoToSocial signs with `hs2019` and requires signed actor fetches) |
| Pixelfed | source release `v0.12.7`, commit `e33026a9e5334d2c124a7321f8b15d4329b8961f`; MySQL 8.4 LTS index digest `sha256:b3b90af2a6552ae30c266fdb7d5dd55f3afb72404bb78d37fe8a23eb857fd3fb` | `followers` row in Pixelfed's MySQL database | Covered: native and sidecar |
| Misskey | official `2026.7.0` image index digest `sha256:2fd5c68fb02a354979caeb37560e0dea50d8a84b78a7b0d769e4e9cf426a4b68` | `following` row joining the exact remote actor and local user | Covered: native and sidecar |
| Friendica | official `2026.05` image index digest `sha256:e496eeb34fc2c9eb24eae94d2835c39e9a715966f625db769b188427b61ece6d` | accepted `contact` row for the exact remote actor and local user | Covered: native and sidecar |
| Castopod | official `1.9.0` image index digest `sha256:3ad8970f1decc9c9009502be3efedcf2f5d9fda5c7c9fd85a4408edc84a0bbb9` | `fediverse_follows` row joining the exact remote actor and production-created podcast actor | Covered: native and sidecar |
| Bonfire Social | `bonfirenetworks/bonfire:1.1.2-social-amd64` image digest `sha256:d78bf7143fb67399071f4773aae2ef804c9c0200eb60d085877990277d558006` | `Bonfire.Social.Graph.Follows.following?/2` for the exact remote actor and local user | Covered: native and sidecar |
| Inkwell | images published by Inkwell's CI for commit `d9ce161c1e5632fc73bd1befbcda150061c8669a` (`inkwell-api` `sha256:cc69ec6e89a269a49425f22eaf0beb8b803dc3eb8df398b0dada338a85d11be8`, `inkwell-web` `sha256:88daba886d592b9725d2a1f3d1f0687547a6614de10e4c0f863579be17bda588`) | accepted `relationships` row joining the exact remote actor and local user | Covered: native and sidecar |
| PeerTube | `chocobozzz/peertube:v9.0.0` image index digest `sha256:dfe4cfa6604ff73ccbf1ed1c20cbf18e9eb997881f906f350ad9b820b0a5e45b` | accepted `actorFollow` row from the exact remote actor to the local channel `interop_channel`; other direction: a new video reaches the Pod, and the Pod's reply is a `videoComment` row | Covered both ways: native and sidecar |
| WriteFreely | `ghcr.io/writefreely/writefreely:v0.17.3` image index digest `sha256:cf82aaddd1de1618c3a6c6804810b88d7799977f763671ac877b67e47502c784` (SQLite) | `remotefollows` row joining the exact remote actor and the local blog `interop`; other direction: a new blog post reaches the Pod | Covered both ways: native and sidecar. Local WriteFreely coverage, never write.as coverage |
| WAFRN | `main` of 2026-12-26: `codeberg.org/wafrn/wafrn-backend:main` image digest `sha256:8223bc91c926d2d8508fc0fec13ca47858e22fed28a00758bff8270ed0f94958` (Codeberg publishes no version tags and deletes old images; 2026.12.02's digest was gone on Dec 26) | accepted `follows` row joining the exact remote actor and the local user `interop`; other direction: a WAFRN post reaches the Pod, WAFRN's follow of the Pod is accepted, and the Pod's post is a WAFRN `posts` row | Covered both ways: native and sidecar |
| Pleroma | source tag `v2.10.0` from git.pleroma.social (commit printed in the build log), run in Akkoma's service | accepted `following_relationships` row, as for Akkoma | Covered: native and sidecar |
| Catodon | `codefloe.com/catodon/catodon:26.12.3`, run in Misskey's lane | `following` row, as for Misskey | Covered: native and sidecar |
| Sharkey | `registry.activitypub.software/transfem-org/sharkey:latest` (digest in the evidence), run in Misskey's lane | `following` row, as for Misskey | Covered: native and sidecar |
| Iceshrimp.NET | `iceshrimp.dev/iceshrimp/iceshrimp.net:latest` (v2026.2-beta on Dec 28; digest in the evidence), with authorized fetch on as it ships | `following` row joining the exact remote actor and local user (Misskey's tables) | Covered: native and sidecar |
| PieFed | source commit `786a342f6a76ef3d1c4a32b64d6f3911ea9bc6f7` from codeberg.org/rimu/pyfedi, built in the lane | `community_member` row for the exact remote actor and the local community `interop` | Covered: native and sidecar |
| Lemmy | `dessalines/lemmy:0.19.22` | accepted `community_follower` row for the exact remote actor and the local community `interop` | Covered: native and sidecar |
| Micro.blog | hosted service | None available to this repository | Externally blocked; requires an isolated paid hosted microblog, ActivityPub identity, credentials, and a durable inbound-follower verification surface |
| write.as | hosted service | None available to this repository | Externally blocked; requires an isolated federated blog and a durable inbound-follower verification surface |
| Bandwagon | package commit `2ae1237360e9aaa28adc21ece59f727fdac1af75`; Emissary `v0.7.0` commit `c775bb854763f9c7dfb9a8cc966567aeee4bf7b3` | None | Externally blocked; not reported as federation coverage |

## Posts, edits, deletes, likes, reposts and quotes (December 27, 2026)

For the targets in `INTERACTION_TARGETS`, [`prove-interactions.sh`](./scripts/prove-interactions.sh) runs fifteen steps in both modes, each through the server's own client API and the Pod's own outbox and inbox: the server finds and follows the Pod's account; a Pod post reaches the server; the server's like, repost and quote reach the Pod, and the Pod approves the quote (FEP-044f); a Pod edit reaches the server; a server post reaches the Pod; the Pod's like, repost and quote reach the server, with the quote approved there; the server's edit and delete reach the Pod; the Pod's delete reaches the server. A community server (Lemmy) runs ten: posts, replies, votes, edits and deletes both ways, since a community can't be followed back, reposted or quoted. A step a server can't do is reported as unsupported, not passed.

| Target | Result | Unsupported |
| --- | --- | --- |
| Mastodon, Akkoma, Pleroma, Catodon, Sharkey, Iceshrimp.NET | all 15, both modes | none |
| Misskey | all it supports, both modes | edits both ways (Misskey has no edits) |
| GoToSocial 0.21 | all it supports, both modes | quotes and quote approval (GoToSocial has no quote posts yet) |
| Lemmy, PieFed | all 10, both modes | follows of the Pod, reposts, quotes |
| Friendica | all it supports, both modes | its edits to the Pod (Friendica's Mastodon API edits a post without setting its `edited` time, and Friendica sends an edit only when that time changes, so the edit never leaves the server) |

Most steps took 1 to 2 s; the slowest were Lemmy's (up to 30 s) and Friendica's (up to 60 s, its queue's interval).

Friendica needed three changes. Its worker daemon runs in its own container, where the web process can't wake it, so queued deliveries waited for its cron timer: 5 minutes by default, set to 1 minute in the test. It reads a QuoteRequest's quote only from an embedded quoting post of type Note and failed the request without one, so the Pod now sends its public quoting post in the QuoteRequest, as Mastodon does (activity-pods#807; followers-only and direct posts still send only the id). Its `statuses/:id` keeps serving a deleted post until a later job removes it, so the Pod's delete is read from the Pod account's timeline there. The Pod also read Friendica's Delete wrongly: it fetched the embedded Tombstone as if it were an id (fixed in #807).

What the steps found and fixed: in ActivityPods (activity-pods#807) quote policies and quote terms, Mastodon's public-only Deletes, quote requests both ways and community Announces; in the sidecar, draft-cavage signatures for servers not known to verify RFC 9421, since Pixelfed answers 200 to an RFC 9421 signature it can't read and drops the activity.

Iceshrimp.NET and PieFed (added December 28) needed no change in ActivityPods or the sidecar. Iceshrimp has no password grant, so the proof signs in on its authorize page, which takes the user name and password itself; the account comes from Iceshrimp's own `--create-user`. PieFed's `init-db` reads the admin password from a terminal only, so the admin is made with the same model calls it uses; PieFed refuses private addresses unless Flask runs in debug mode, which the lane sets (the test network is private). Its client API follows Lemmy's under `/api/alpha` with a few names changed (`title` for a post's name, `body` for a comment). PieFed's Python 3.13 also checks certificates strictly, which made the test CA state its key usage.

## What the lanes needed from ActivityPods master

Running the lanes against `master` instead of the August candidate first failed for all nine targets. activity-pods#569 fixed, among other things: unsigned remote actor fetches with `Accept: application/json` (GoToSocial and Bonfire refuse unsigned fetches; Misskey, Castopod and Inkwell answer HTML), `Content-Type: application/json` on native delivery (Friendica answers 415), a keyId that did not match the presented `#main-key` (Akkoma), the signing service reading the actor over HTTP and missing its key (every sidecar delivery), `hs2019` signatures (GoToSocial), Misskey's `Key`-typed keys, and the actor document's type array and missing security context (Akkoma, Friendica, Misskey, Bonfire).

## The other direction (WAFRN, PeerTube, WriteFreely)

For these three the lanes also prove what each server allows the other way, with [`exchange-real-posts.sh`](./scripts/exchange-real-posts.sh): the server's own post (a WAFRN post, a PeerTube video, a WriteFreely blog post) reaches the Pod that follows it, read from the Pod's `activitypub.inbox.received` event; WAFRN's admin follows the Pod and WAFRN marks the follow accepted; and a Pod post (WAFRN) or a Pod reply on the video (PeerTube) is stored by the server. PeerTube users can only follow channels and WriteFreely blogs follow no one, so those two have no follow of a Pod to prove.

This needed three ActivityPods fixes (activity-pods#584): a Pod's Accept now carries the Follow itself (WAFRN accepts nothing else); an inbox page skips items another server won't serve (PeerTube answers 406, WAFRN 401); and posts go out, and are served on read, with the full public address and a `published` date (PeerTube rejected `"as:Public"`, and PeerTube and WAFRN dropped a post with no `published`).

## WAFRN and WriteFreely run like public servers

WriteFreely v0.17.3 and WAFRN 2026.12 both refuse to fetch from a private
address, with no setting to allow one, so on the shared private Docker network
neither could fetch a Pod's key. WAFRN then answers every signed delivery with
429 Retry-After (it waits for the actor fetch that never succeeds); WriteFreely
drops it. Each runs alone on its own network, which the proof router joins:
WriteFreely in 198.18.0.0/24 (not private to Go), WAFRN in 11.0.0.0/27 (public
unicast to ipaddr.js, on an internal network so nothing is routed anywhere).
WAFRN's guard (`@atproto-labs/fetch-node`) also refuses `.test`, `.local`,
`.localhost`, `.invalid` and `.example` names, so in the WAFRN lane the Pods are
served at `activitypods.internal` (ICANN's TLD reserved for private use). None
of this changes WAFRN or WriteFreely; it makes the test network look like
the public one they're built for. Neither needed a change in ActivityPods.

## Bonfire Social history

Bonfire `v1.0.6` could not bootstrap a clean database (its migrations ran out of order), so the lane was blocked until it moved to `1.1.2`, which bootstraps with the migration task its release guide documents. The fixture is [`docker-compose.bonfire.yml`](./docker-compose.bonfire.yml) and the bootstrap is [`bootstrap-bonfire-account.sh`](./scripts/bootstrap-bonfire-account.sh).

## Bandwagon blocker

Bandwagon is not a standalone federation server. Its upstream README says that Emissary must be installed first and that Bandwagon is then installed by opening Emissary's setup console and adding a Git adapter under **Server Settings > Packages**. At the pinned package commit, upstream provides no tagged Bandwagon release, container, noninteractive package-install command, or machine-readable completion check for that setup-console operation.

Running plain Emissary would only prove Emissary federation and must not be labeled a Bandwagon result. A reproducible Bandwagon lane therefore remains blocked until one of these is available and pinned:

1. an upstream-supported noninteractive package installation/bootstrap command plus a deterministic target actor; or
2. a versioned Bandwagon server image/fixture with a documented durable follower query.

Evidence:

- Bandwagon package instructions: <https://github.com/EmissarySocial/bandwagon/blob/2ae1237360e9aaa28adc21ece59f727fdac1af75/README.md#build-with-emissary>
- Emissary federation behavior (which is not by itself Bandwagon coverage): <https://github.com/EmissarySocial/emissary/blob/c775bb854763f9c7dfb9a8cc966567aeee4bf7b3/FEDERATION.md#activitypub>

## Pixelfed database pin

Pixelfed v0.12.7's upstream compose file names the mutable `mysql:9` tag. The
current image rejects Laravel Pulse's `unhex(md5(key))` generated column during
Pixelfed's own migrations. The proof lane therefore pins MySQL 8.4 LTS by OCI
index digest. This is a deployment compatibility correction, not a change to
Pixelfed or its federation behavior.

## Hosted Micro.blog blocker

Micro.blog's documented ActivityPub identity requires a paid hosted microblog.
Its authenticated JSON API can follow and unfollow users and list accounts a
user follows, but it does not document an endpoint that proves an inbound
ActivityPub follower was durably processed by the hosted blog. This repository
also has no isolated Micro.blog test tenant or credential. Sending a Follow to
an arbitrary public account would mutate someone else's hosted service and an
HTTP response alone would not satisfy the proof contract.

A real lane requires all of the following before it can be enabled:

1. a dedicated paid Micro.blog test blog with ActivityPub enabled;
2. a repository environment containing its directional credential; and
3. an official authenticated or public API that verifies the exact inbound
   follower after each native and external run, including deterministic cleanup.

Evidence:

- ActivityPub account requirement: <https://help.micro.blog/t/how-do-i-change-my-custom-domain-name-for-the-fediverse/2807>
- authenticated JSON API surface: <https://help.micro.blog/t/json-api/97>
- ActivityPub behavior: <https://help.micro.blog/t/following-users/36>

## Hosted write.as blocker

write.as supports ActivityPub for a federated public blog, but the hosted
service is not an interchangeable label for a local WriteFreely deployment.
This repository has no dedicated write.as test blog or credential, and the
official documentation does not provide a server-side persistence query or
authenticated inbound-follower endpoint suitable for exact remote processing
evidence. Creating an anonymous production account from CI or using a public
third-party blog would be an unauthorized external mutation, not a fixture.

A real lane requires a dedicated write.as test blog, a supported credentialed
provisioning/reset mechanism, and a durable exact-follower verification surface.
Until then, a local WriteFreely proof may be useful additional implementation
coverage but must not be reported as write.as coverage.

Evidence:

- hosted federation setup: <https://howto.write.as/enabling-federation>
- hosted federated-blog entry point: <https://write.as/new/blog/federated>
