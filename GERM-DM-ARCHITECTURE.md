# Germ support

**Status**: step 1 built (sidecar PR 586); steps 2 to 4 planned; step 5 waits on Germ.
**Last updated**: December 26, 2026. This replaces the May 1 plan, which treated Germ as Bluesky chat (`chat.bsky.*`). It is not.

## What Germ is

Germ is its own end-to-end encrypted messaging app (MLS with a post-quantum extension), on iOS and Android. It uses ATProto only to say how to reach an account; the messages themselves never pass through a PDS or the Bluesky chat service.

Sources: Germ's "2026 pro-social" post (germnetwork.com/blog/2026-pro-social), the `com.germnetwork.declaration` lexicon, and Germ's public message-server draft (github.com/germ-network/atproto-pmr, first draft Dec 14 2026).

## How an account is reached

When someone signs up for Germ with their ATProto account, Germ writes one record to the account's repo:

- Collection `com.germnetwork.declaration`, record key `self`.
- Fields: `version` (semver), `currentKey` (bytes), `messageMe` (`showButtonTo`: `none`, `usersIFollow` or `everyone`, and `messageMeUrl`), `invitation` (bytes), `continuityProofs`.

Other apps read that record and show a "Message on Germ" button:

| The profile's record | Show the button |
|---|---|
| No record, or no `messageMe` | No |
| `showButtonTo: everyone` | Yes |
| `showButtonTo: usersIFollow` | Only if the profile's owner follows the viewer |
| Anything else | No |

The button opens `messageMeUrl`, with `/android`, `/iOS` or `/web` for the viewer's device, then `#<profile DID>+<viewer DID>`. A logged-out viewer leaves out `+<viewer DID>`.

## How it fits with our chats

- **Encrypted Chat** (OpenMLS, keys on devices, the Pod stores only ciphertext) stays the default for every new conversation in Paper.
- **Bluesky chat** (`chat.bsky.*`) stays for people only on Bluesky.
- **Germ** is an extra button on profiles that offer it. It is never the default, and Paper does not read or send Germ messages.

Reading or sending Germ messages from our apps can't be done yet: Germ's message-server draft leaves out the message body schemas and how grant addresses are derived, which a second implementation needs.

## Plan

1. **Keep other apps' records.** Our server refused any collection it does not translate, so Germ's sign-up failed, and so did the Bluesky app's `chat.bsky.actor.declaration`. Now any well-formed collection is kept in the account's repo as it is, with no fediverse copy, as a PDS does (`fedify-sidecar/src/at-adapter/writes/UnprojectedRecordWriteGateway.ts`). Built.
2. **Test the sign-up with testr2.** The account's owner signs in to Germ on a phone with testr2's handle; we check the declaration record lands and is served by `com.atproto.repo.getRecord`.
3. **"Message on Germ" in Paper and Memory,** following the table above, styled as Paper's existing profile buttons.
4. **Tidy up.** Memory's `GermNetworkRouter.ts` posts to Memory's own chat, not to Germ, and nothing imports it: remove it and its test, in Memory's repo.
5. **Later: our own Germ message server,** once Germ publishes the rest of its spec.
