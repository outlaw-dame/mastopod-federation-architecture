#!/usr/bin/env node
import fs from 'node:fs';
import { createHash } from 'node:crypto';

const [evidencePath, originPath, targetHost, outputPath] = process.argv.slice(2);
if (!evidencePath || !originPath || !targetHost) {
  console.error('usage: assert-real-signing-call.mjs <signing-api.jsonl> <external-origin.json> <target-host> [output.json]');
  process.exit(2);
}

const MAX_EVIDENCE_BYTES = 10 * 1024 * 1024;
const EXPECTED_SIGNED_HEADERS = '(request-target) host date digest';
const EXPECTED_RFC9421_COMPONENTS = '@method @target-uri content-digest';

const origin = JSON.parse(fs.readFileSync(originPath, 'utf8'));
if (origin.ok !== true || origin.mode !== 'external' || origin.durableHandoffQueued !== true || origin.nativeRemotePostSuppressed !== true) {
  console.error('external origin evidence does not prove the fail-closed sidecar handoff invariants');
  process.exit(1);
}
const { actorUri, activityId, remoteActorUri } = origin;
if (![actorUri, activityId, remoteActorUri].every(value => typeof value === 'string' && value.length > 0)) {
  console.error('external origin evidence is missing actorUri, activityId, or remoteActorUri');
  process.exit(1);
}
const remoteDeliveryTarget = origin.remoteDeliveryTarget;
if (!remoteDeliveryTarget || typeof remoteDeliveryTarget !== 'object' || Array.isArray(remoteDeliveryTarget)) {
  console.error('external origin evidence is missing the authoritative remote delivery target');
  process.exit(1);
}
const targetKeys = Object.keys(remoteDeliveryTarget).sort();
const allowedTargetKeys = ['actorUri', 'deliveryUrl', 'inboxUrl', 'sharedInboxUrl', 'targetDomain'];
if (targetKeys.some(key => !allowedTargetKeys.includes(key))) {
  console.error('external origin remote delivery target contains unsupported fields');
  process.exit(1);
}
if (remoteDeliveryTarget.actorUri !== remoteActorUri) {
  console.error('external origin remote delivery target does not match remoteActorUri');
  process.exit(1);
}

function parseCredentialFreeUrl(value) {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value) return null;
  try {
    const parsed = new URL(value);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash) return null;
    return parsed;
  } catch {
    return null;
  }
}

const inboxUrl = parseCredentialFreeUrl(remoteDeliveryTarget.inboxUrl);
const sharedInboxUrl = remoteDeliveryTarget.sharedInboxUrl === undefined
  ? null
  : parseCredentialFreeUrl(remoteDeliveryTarget.sharedInboxUrl);
// The Pod's plan names the endpoint it would pick (shared inbox when advertised).
const deliveryUrl = parseCredentialFreeUrl(remoteDeliveryTarget.deliveryUrl);
const expectedDeliveryUrl = sharedInboxUrl || inboxUrl;
// The sidecar makes the final choice: like Mastodon, it only uses a shared inbox
// when at least OUTBOUND_SHARED_INBOX_MIN_RECIPIENTS (default 2) recipients share
// it. This proof is one Follow to one actor, so by default the signed POST goes
// to the actor's own inbox. Some servers (Inkwell) ignore Follows at the shared inbox.
const rawMinRecipients = process.env.OUTBOUND_SHARED_INBOX_MIN_RECIPIENTS ?? '2';
if (!/^[1-9][0-9]{0,6}$/u.test(rawMinRecipients)) {
  console.error('OUTBOUND_SHARED_INBOX_MIN_RECIPIENTS must be a whole number of at least 1');
  process.exit(2);
}
const sharedInboxMinRecipients = Number(rawMinRecipients);
const PLAN_RECIPIENT_COUNT = 1;
const requestedTarget = parseCredentialFreeUrl(`https://${targetHost}`);
if (
  !inboxUrl ||
  (remoteDeliveryTarget.sharedInboxUrl !== undefined && !sharedInboxUrl) ||
  !deliveryUrl ||
  !expectedDeliveryUrl ||
  !requestedTarget ||
  requestedTarget.pathname !== '/' ||
  requestedTarget.search !== '' ||
  deliveryUrl.href !== expectedDeliveryUrl.href ||
  deliveryUrl.host !== requestedTarget.host ||
  remoteDeliveryTarget.targetDomain !== deliveryUrl.hostname.toLowerCase()
) {
  console.error('external origin remote delivery target is invalid or does not match the requested host');
  process.exit(1);
}
const signedDeliveryUrl = sharedInboxUrl && PLAN_RECIPIENT_COUNT >= sharedInboxMinRecipients
  ? sharedInboxUrl
  : inboxUrl;
if (signedDeliveryUrl.host !== requestedTarget.host) {
  console.error('external origin actor inbox is not on the requested host');
  process.exit(1);
}

const actorUrl = parseCredentialFreeUrl(actorUri);
if (!actorUrl || actorUrl.search || actorUrl.hash) {
  console.error('external origin actorUri cannot own a signing key');
  process.exit(1);
}
// Pods sign as Mastodon does, with the key inside the actor document at
// <actor>#main-key; Bonfire only resolves that form (not SemApps' /keys/main).
actorUrl.hash = 'main-key';
const expectedKeyId = actorUrl.toString();

const rows = fs.existsSync(evidencePath)
  ? (() => {
      if (fs.statSync(evidencePath).size > MAX_EVIDENCE_BYTES) {
        throw new Error('signing evidence exceeds the 10 MiB safety limit');
      }
      return fs.readFileSync(evidencePath, 'utf8').split(/\n/u).filter(Boolean).map((line, index) => {
        try { return JSON.parse(line); }
        catch { throw new Error(`signing evidence line ${index + 1} is not valid JSON`); }
      });
    })()
  : [];
const matches = [];
const successfulPostCalls = [];

for (const row of rows) {
  if (row.schema !== 'ap.real-signing-api-call.v1') continue;
  if (row.path !== '/api/internal/signatures/batch' || row.responseStatus !== 200) continue;
  if (!Array.isArray(row.request?.requests) || !Array.isArray(row.response?.results)) continue;
  if (row.request.requests.length !== row.response.results.length) continue;
  const requestIds = row.request.requests.map(item => item?.requestId);
  if (requestIds.some(id => typeof id !== 'string' || id.length === 0) || new Set(requestIds).size !== requestIds.length) continue;

  row.request.requests.forEach((requestItem, index) => {
    const result = row.response.results[index];
    if (result?.ok === true && requestItem?.method === 'POST' && /^ap_post_v1(?:_ct)?$/u.test(requestItem?.profile || '')) {
      let posted = null;
      try { posted = JSON.parse(requestItem.body?.bytes || 'null'); } catch { /* not JSON */ }
      successfulPostCalls.push({
        requestId: requestItem.requestId,
        actorUri: requestItem.actorUri,
        targetHost: requestItem.target?.host,
        targetPath: requestItem.target?.path,
        activityType: posted?.type ?? null,
        objectType: typeof posted?.object === 'object' && posted.object ? posted.object.type ?? null : null,
        profile: requestItem.profile,
        isThisFollow: posted?.id === activityId,
        followObject: posted?.id === activityId ? posted?.object ?? null : undefined,
        keyId: result.meta?.keyId ?? null,
        signedHeaders: result.meta?.signedHeaders ?? null,
        algorithm: result.meta?.algorithm ?? null
      });
    }
    if (requestItem.actorUri !== actorUri) return;
    if (requestItem.method !== 'POST' || requestItem.profile !== 'ap_post_v1') return;
    if (requestItem.target?.host !== signedDeliveryUrl.host) return;
    if (requestItem.target?.path !== signedDeliveryUrl.pathname) return;
    if ((requestItem.target?.query || '') !== signedDeliveryUrl.search.replace(/^\?/u, '')) return;
    if (requestItem.body?.encoding !== 'utf8' || typeof requestItem.body?.bytes !== 'string') return;
    let activity;
    try { activity = JSON.parse(requestItem.body.bytes); } catch { return; }
    if (activity?.type !== 'Follow' || activity?.id !== activityId || activity?.actor !== actorUri || activity?.object !== remoteActorUri) return;
    if (!result || result.ok !== true || result.requestId !== requestItem.requestId) return;
    const keyId = result.meta?.keyId;
    const signature = result.outHeaders?.Signature;
    const digest = result.outHeaders?.Digest;
    const date = result.outHeaders?.Date;
    const bodySha256Base64 = createHash('sha256').update(requestItem.body.bytes, 'utf8').digest('base64');
    if (keyId !== expectedKeyId) return;
    if (typeof signature !== 'string') return;
    if (result.meta?.bodySha256Base64 !== bodySha256Base64) return;
    const signatureInput = result.outHeaders?.['Signature-Input'];
    if (typeof signatureInput === 'string') {
      // RFC 9421, which the sidecar tries first: the Content-Digest (RFC 9530) must be the body's.
      if (!signatureInput.includes(`keyid="${keyId}"`)) return;
      if (result.meta?.signedHeaders !== EXPECTED_RFC9421_COMPONENTS || result.meta?.algorithm !== 'rsa-v1_5-sha256') return;
      if (result.outHeaders?.['Content-Digest'] !== `sha-256=:${bodySha256Base64}:`) return;
    } else {
      // draft-cavage, the fallback for servers that refuse RFC 9421.
      if (!signature.includes(`keyId="${keyId}"`)) return;
      if (!signature.includes(`headers="${EXPECTED_SIGNED_HEADERS}"`)) return;
      if (typeof date !== 'string' || !Number.isFinite(Date.parse(date))) return;
      if (digest !== `SHA-256=${bodySha256Base64}`) return;
      if (result.meta?.signedHeaders !== EXPECTED_SIGNED_HEADERS || result.meta?.algorithm !== 'rsa-sha256') return;
    }
    matches.push({
      requestId: requestItem.requestId,
      actorUri,
      targetHost,
      targetPath: requestItem.target.path,
      activityId,
      bodySha256Base64,
      keyId,
      signedHeaders: result.meta?.signedHeaders || null,
      format: typeof signatureInput === 'string' ? 'rfc9421' : 'draft-cavage'
    });
  });
}

// The Follow must be signed exactly once. Other deliveries the Pod makes on its own (a new account's
// profile, for one) are listed in the evidence, not refused: they are not this proof's subject.
const otherSuccessfulPosts = successfulPostCalls.filter(call => !matches.some(match => match.requestId === call.requestId));
// The sidecar signs RFC 9421 first and, when the server refuses that, signs the same Follow again in the
// draft-cavage form: one signature, or one of each form, is right; anything else is a duplicate delivery.
const formats = matches.map(match => match.format);
const signedOnce = matches.length === 1 || (matches.length === 2 && new Set(formats).size === 2);
if (!signedOnce) {
  console.error(`expected one plan-bound successful ActivityPods POST signing result for actor=${actorUri} targetHost=${targetHost}; exact=${matches.length} allSuccessfulPosts=${successfulPostCalls.length}`);
  console.error(JSON.stringify({ otherSuccessfulPosts }));
  process.exit(1);
}

const evidence = {
  schema: 'activitypods.activitypub.real-signing-proof.v1',
  ok: true,
  actorUri,
  targetHost,
  activityId,
  remoteActorUri,
  remoteDeliveryTarget,
  deliveredInboxPaths: [...new Set(matches.map(match => match.targetPath))],
  bodySha256Base64: [...new Set(matches.map(match => match.bodySha256Base64))],
  successfulSigningCalls: matches.length,
  signatureFormats: formats,
  allSuccessfulPostSigningCalls: successfulPostCalls.length,
  otherSuccessfulPosts,
  signerKeyIds: [...new Set(matches.map(match => match.keyId))],
  requestIds: [...new Set(matches.map(match => match.requestId))]
};

const json = `${JSON.stringify(evidence, null, 2)}\n`;
if (outputPath) fs.writeFileSync(outputPath, json);
process.stdout.write(json);
