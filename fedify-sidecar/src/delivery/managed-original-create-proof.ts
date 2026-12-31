/**
 * Inactive managed participant Create proof, no ingress/queue/receiver caller.
 * Ordinary HTTP-signature routing and normalized JSON remain unchanged.
 */
import { createHash } from "node:crypto";
import stable from "fast-json-stable-stringify";
import { base58btc } from "multiformats/bases/base58";
import { preloadedContexts, verifyObject } from "@fedify/fedify";
import { Create, type DocumentLoader } from "@fedify/fedify/vocab";
import type { RemoteJsonDocumentResult } from "../federation/fep8fcf/RemoteKeyDocumentFetcher.js";

const AS = "https://www.w3.org/ns/activitystreams";
const DI = "https://w3id.org/security/data-integrity/v2";
const PUBLIC = AS + "#Public";
const MAX = 256 * 1024;
type Json = Record<string, unknown>;
const record = (value: unknown): Json | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : null;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const allowedContexts = new Set([AS, DI, "https://w3id.org/security/v1", "https://w3id.org/security/v2",
  "https://w3id.org/security/multikey/v1", "https://w3id.org/security/data-integrity/v1", "https://gotosocial.org/ns", "https://www.w3.org/ns/did/v1"]);
const ref = (value: unknown) => typeof value === "string" ? value : record(value)?.["id"];
function bareRef(value: unknown): unknown {
  if (typeof value === "string") return value;
  const object = record(value);
  return object && Object.keys(object).length === 1 ? object["id"] : null;
}
function uri(value: unknown, fragment = false): URL | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const result = new URL(value);
    return result.href === value && result.protocol === "https:" && !result.username && !result.password &&
      !result.search && (fragment || !result.hash) ? result : null;
  } catch { return null; }
}
function publicOnly(value: Json) {
  const to = Array.isArray(value["to"]) ? value["to"] : [value["to"]];
  return to.length === 1 && typeof to[0] === "string" && [PUBLIC, "as:Public", "Public"].includes(to[0]) &&
    ["cc", "bto", "bcc", "audience"].every(key => value[key] === undefined);
}
const exactFields = (value: Json, allowed: string[]) => Object.keys(value).every(key => allowed.includes(key));
function copiedPublicAudience(value:Json,followers:string|null):boolean {
  if(followers===null)return publicOnly(value);
  const to=Array.isArray(value["to"])?value["to"]:[value["to"]],cc=Array.isArray(value["cc"])?value["cc"]:[value["cc"]];
  return to.length===1&&typeof to[0]==="string"&&[PUBLIC,"as:Public","Public"].includes(to[0])&&cc.length===1&&cc[0]===followers&&
    ["bto","bcc","audience"].every(name=>!Object.hasOwn(value,name));
}
function comparisonMap(value: Json,followers:string|null=null): Json | null {
  const object = record(value["object"]);
  if (!object || !copiedPublicAudience(value,followers) || !copiedPublicAudience(object,followers)) return null;
  // Fedify 2.4.7's verified inbox reserializes Public alias to its full
  // IRI. Only this exact semantic change is allowed for the ordinary copy;
  // all content/proof/context fields remain exact. Verify the original map.
  return { ...value, to: PUBLIC, object: { ...object, to: PUBLIC } };
}
function compactOriginal(raw: string): Json | null {
  if (typeof raw !== "string" || Buffer.byteLength(raw, "utf8") > MAX) return null;
  // Narrow qualification: retain exact compact JSON. Reject duplicate object
  // keys/ambiguous lexical forms rather than normalizing before proof. Ordinary
  // federated ingress is unaffected; broader whitespace/JSON forms are future.
  try {
    const value = record(JSON.parse(raw));
    if (!value || JSON.stringify(value) !== raw) return null;
    const pending: unknown[] = [value];
    // JCS requires valid Unicode scalar strings; do not accept lone surrogates.
    while (pending.length) {
      const item = pending.pop();
      if (typeof item === "string" && /[\uD800-\uDFFF]/u.test(item)) return null;
      if (Array.isArray(item)) pending.push(...item);
      else if (record(item)) pending.push(...Object.keys(item as Json), ...Object.values(item as Json));
    }
    return value;
  } catch { return null; }
}
let defaultContextFingerprint: Promise<string> | undefined;
const contextLoader: DocumentLoader = async url => {
  const data = (preloadedContexts as Record<string, unknown>)[url];
  if (!allowedContexts.has(url) || !data) throw Error("Unapproved proof context");
  return { documentUrl: url, contextUrl: null, document: structuredClone(data) };
};
function safeKeyContext(value: unknown) {
  const contexts = Array.isArray(value) ? value : [value];
  const assertionAlias = { assertionMethod: { "@id": "https://w3id.org/security#assertionMethod", "@type": "@id" } };
  return contexts.length <= 8 && contexts.every(context => typeof context === "string"
    ? allowedContexts.has(context) : stable(context) === stable(assertionAlias));
}
function currentKeyRecord(key: Json, verificationMethod: string, author: string): boolean {
  if (key["id"] !== verificationMethod || key["type"] !== "Multikey" || bareRef(key["controller"]) !== author ||
      (key["owner"] !== undefined && bareRef(key["owner"]) !== author) ||
      ["@id", "@type", "sec:controller", "sec:owner", "sec:publicKeyMultibase",
        "https://w3id.org/security#controller", "https://w3id.org/security#owner", "https://w3id.org/security#publicKeyMultibase"].some(name => key[name] !== undefined) ||
      (key["@context"] !== undefined && !safeKeyContext(key["@context"])) ||
      ["secretKeyMultibase", "privateKeyPem", "privateKeyJwk"].some(name => key[name] !== undefined) ||
      ["revoked", "expires", "expiration"].some(name => key[name] !== undefined || key["sec:" + name] !== undefined ||
        key["https://w3id.org/security#" + name] !== undefined)) return false;
  const encoded = key["publicKeyMultibase"];
  if (typeof encoded !== "string" || encoded.length > 128) return false;
  try {
    const bytes = base58btc.decode(encoded);
    return bytes.length === 34 && bytes[0] === 0xed && bytes[1] === 1 && base58btc.encode(bytes) === encoded;
  } catch { return false; }
}
export interface ManagedCreateScope {
  ownerUri: string; rootUri: string; historyUri: string; parentUri: string;
  activityUri: string; authorUri: string; objectUri: string;
}
export interface ManagedCreateProofEvidence extends ManagedCreateScope {
  verificationMethod: string; createDigest: string; proofDigest: string;
  originalDigest: string; normalizedDigest: string;
}
export type FetchManagedProofDocument = (uri: string) => Promise<RemoteJsonDocumentResult | null>;
export interface ManagedCreateProofClassification {
  grade: "exact-original-jcs" | "public-alias-compatibility-only";
  evidence: ManagedCreateProofEvidence;
}

/** Fedify may authenticate the narrowly equivalent normalized Public map.
 * Strict managed scope additionally requires Ed25519 over the original
 * canonical JCS map itself. No normalization is applied before this test. */
async function verifyExactJcsDocument(document: Json, proof: Json, publicKey: Uint8Array, signature: Uint8Array) {
  if (stable(proof["@context"]) !== stable(document["@context"])) return false;
  const { proofValue: _value, ...options } = proof;
  void _value;
  const key = await crypto.subtle.importKey("raw", new Uint8Array(publicKey), { name: "Ed25519" }, false, ["verify"]);
  const hash = (value: Json) => createHash("sha256").update(stable(value)).digest();
  return crypto.subtle.verify("Ed25519", key, new Uint8Array(signature), Buffer.concat([hash(options), hash(document)]));
}

/** No raw caller proof verdict is accepted. The supplied scope must eventually
 * come from the provider's exact current owner/root/parent decision. Testable
 * narrow helper only; does not admit, emit Add, persist or authorize delivery. */
interface OriginalProofInput {rawBody:string;normalizedBody:string;transportActorUri:string;scope:ManagedCreateScope}
export async function classifyManagedOriginalCreateProof(input:OriginalProofInput,fetchFresh:FetchManagedProofDocument):Promise<ManagedCreateProofClassification|null>{
  // Keep existing bootstrap scope/diagnostic behavior separate.
  return classifyManagedOriginalCreateProofInternal(input,fetchFresh);
}
async function classifyManagedOriginalCreateProofInternal(input:OriginalProofInput,fetchFresh:FetchManagedProofDocument,
  publishedScope?:{followers:string|null}):Promise<ManagedCreateProofClassification|null>{
  try {
    const { scope, rawBody, normalizedBody, transportActorUri } = input;
    const owner = uri(scope.ownerUri), author = uri(scope.authorUri), root = uri(scope.rootUri),
      parent = uri(scope.parentUri), history = uri(scope.historyUri), create = uri(scope.activityUri), object = uri(scope.objectUri);
    if (!owner || !author || !root || !parent || !history || !create || !object ||
        root.origin !== owner.origin || history.href !== root.href + (publishedScope?"/context/managed-history":"/context/history") ||
        create.origin !== author.origin || object.origin !== author.origin || transportActorUri !== author.href) return null;
    const original = compactOriginal(rawBody), normalized = compactOriginal(normalizedBody);
    if (!original || !normalized) return null;
    const followers=publishedScope?.followers??null;
    const originalComparison = comparisonMap(original,followers), normalizedComparison = comparisonMap(normalized,followers);
    if (!originalComparison || !normalizedComparison || stable(originalComparison) !== stable(normalizedComparison)) return null;
    const contexts = original["@context"];
    const pinnedContext = await (defaultContextFingerprint ??= new Create({}).toJsonLd().then(value => stable((value as Json)["@context"])));
    if (stable(contexts) !== stable([AS, DI]) && stable(contexts) !== pinnedContext) return null;
    if (!exactFields(original, ["@context", "id", "type", "actor", "context", "to", "object", "proof", "published", "updated",...(followers?["cc"]:[])]) ||
        original["type"] !== "Create" || original["id"] !== create.href || bareRef(original["actor"]) !== author.href ||
        bareRef(original["context"]) !== history.href || !copiedPublicAudience(original,followers) ||
        ["published", "updated"].some(name => original[name] !== undefined && typeof original[name] !== "string")) return null;
    const note = record(original["object"]), proof = record(original["proof"]);
    if (!note || !exactFields(note, ["id", "type", "attributedTo", "inReplyTo", "content", "to", "published", "updated", "summary", "name", "mediaType", "sensitive",...(followers?["cc"]:[])]) ||
        typeof note["content"] !== "string" ||
        ["published", "updated", "summary", "name", "mediaType"].some(name => note[name] !== undefined && typeof note[name] !== "string") ||
        (note["sensitive"] !== undefined && typeof note["sensitive"] !== "boolean") || note["type"] !== "Note" || note["id"] !== object.href ||
        bareRef(note["attributedTo"]) !== author.href || bareRef(note["inReplyTo"]) !== parent.href || !copiedPublicAudience(note,followers) ||
        !proof || !exactFields(proof, ["@context", "type", "created", "cryptosuite", "proofPurpose", "proofValue", "verificationMethod"]) ||
        (proof["@context"] !== undefined && stable(proof["@context"]) !== stable(contexts)) || proof["type"] !== "DataIntegrityProof" || proof["cryptosuite"] !== "eddsa-jcs-2022" ||
        proof["proofPurpose"] !== "assertionMethod" || typeof proof["proofValue"] !== "string" || proof["proofValue"].length > 128 ||
        typeof proof["created"] !== "string" || !Number.isFinite(Date.parse(proof["created"]))) return null;
    const proofBytes = base58btc.decode(proof["proofValue"]);
    if (proofBytes.length !== 64 || base58btc.encode(proofBytes) !== proof["proofValue"]) return null;
    const key = uri(proof["verificationMethod"], true);
    if (!key || key.origin !== author.origin) return null;
    // Only the exact current author and named public verification method are
    // fetched through the existing pinned-DNS, bounded remote document client.
    // Require the exact final URL rather than trusting aliases or redirects.
    const cache = new Map<string, Json>();
    const baseKey = new URL(key.href); baseKey.hash = "";
    const fetchExact = async (url: string): Promise<Json> => {
      const present = cache.get(url);
      if (present) return present;
      const fetched = await fetchFresh(url);
      if (!fetched || fetched.resolvedUrl !== url || !record(fetched.document)) throw Error("Unknown origin document");
      const doc = fetched.document;
      if (Buffer.byteLength(JSON.stringify(doc), "utf8") > MAX) throw Error("Oversized proof document");
      cache.set(url, doc);
      return doc;
    };
    const actor = await fetchExact(author.href);
    if (actor["id"] !== author.href || actor["type"] !== "Person" || !safeKeyContext(actor["@context"]) ||
      ["@id", "@type", "sec:assertionMethod", "https://w3id.org/security#assertionMethod"].some(name => actor[name] !== undefined)) return null;
    const assertions = Array.isArray(actor["assertionMethod"]) ? actor["assertionMethod"] : [actor["assertionMethod"]];
    const matches = assertions.filter(item => ref(item) === key.href);
    if (matches.length !== 1) return null;
    const embedded = record(matches[0]);
    const embeddedKey = embedded?.["type"] === "Multikey" ? embedded : null;
    const keyDoc = baseKey.href === author.href ? embeddedKey : await fetchExact(baseKey.href);
    if (!keyDoc || !currentKeyRecord(keyDoc, key.href, author.href) ||
        (embeddedKey && (!currentKeyRecord(embeddedKey, key.href, author.href) ||
          embeddedKey["publicKeyMultibase"] !== keyDoc["publicKeyMultibase"]))) return null;
    const loader: DocumentLoader = async url => {
      if (allowedContexts.has(url)) return contextLoader(url);
      if (url !== author.href && url !== key.href && url !== baseKey.href) throw Error("Unexpected proof origin");
      const requested = url === key.href ? baseKey.href : url;
      return { documentUrl: requested, contextUrl: null, document: structuredClone(await fetchExact(requested)) };
    };
    const verified = await verifyObject(Create, original, { documentLoader: loader, contextLoader });
    if (!verified || verified.id?.href !== create.href || verified.actorId?.href !== author.href) return null;
    const { proof: _proof, ...document } = original;
    void _proof;
    const publicBytes = base58btc.decode(keyDoc["publicKeyMultibase"] as string).subarray(2);
    const exact = await verifyExactJcsDocument(document, proof, publicBytes, proofBytes);
    // Diagnostic compatibility only: pinned Fedify's native serializer may
    // emit aliases even when it signed both complete Public IRIs. Keep the
    // actual signed digest distinct from the raw and projection hashes.
    const { proof: _projectedProof, ...canonicalPublicDocument } = originalComparison;
    void _projectedProof;
    const aliasOnly = !exact && stable(document) !== stable(canonicalPublicDocument) &&
      await verifyExactJcsDocument(canonicalPublicDocument, proof, publicBytes, proofBytes);
    if (!exact && !aliasOnly) return null;
    const signedDocument = exact ? document : canonicalPublicDocument;
    return { grade: exact ? "exact-original-jcs" : "public-alias-compatibility-only",
      evidence: { ...scope, verificationMethod: key.href, createDigest: digest(stable(signedDocument)),
        proofDigest: digest(stable(proof)), originalDigest: digest(rawBody), normalizedDigest: digest(stable(normalized)) } };
  } catch { return null; }
}

/** Only exact original canonical JCS is eligible for the strict inactive
 * managed path. Compatibility diagnostics are never admission evidence. */
export async function verifyManagedOriginalCreate(input: {
  rawBody: string; normalizedBody: string; transportActorUri: string; scope: ManagedCreateScope;
}, fetchFresh: FetchManagedProofDocument): Promise<ManagedCreateProofEvidence | null> {
  const classified = await classifyManagedOriginalCreateProof(input, fetchFresh);
  return classified?.grade === "exact-original-jcs" ? classified.evidence : null;
}


// This explicit version is obtained only from the provider's current routed
// published-scope observation. It cannot be inferred from an incoming
// context pointer, an unchecked flag, or the bootstrap f228 receipt.
export interface PublishedManagedCreateScope extends ManagedCreateScope {
  version:"published-managed-v2";rootCreateUri:string;epoch:string;rootRawSha:string;
  audienceMode:"public-only"|"public-followers";followersUri:string|null;
}
export interface PublishedManagedCreateProofEvidence extends ManagedCreateProofEvidence {
  version:"published-managed-v2";rootCreateUri:string;epoch:string;rootRawSha:string;
  audienceMode:"public-only"|"public-followers";followersUri:string|null;
}
export async function verifyPublishedManagedOriginalCreate(input:Omit<OriginalProofInput,"scope">&{scope:PublishedManagedCreateScope},fetchFresh:FetchManagedProofDocument):Promise<PublishedManagedCreateProofEvidence|null>{
  try{
    const scope=record(input.scope),hex=/^[0-9a-f]{64}$/u;
    if(!scope||Object.keys(scope).length!==13||!exactFields(scope,["version","rootCreateUri","epoch","rootRawSha","audienceMode","followersUri",
      "ownerUri","rootUri","historyUri","parentUri","activityUri","authorUri","objectUri"])||
      scope["version"]!=="published-managed-v2"||typeof scope["epoch"]!=="string"||!hex.test(scope["epoch"])||
      typeof scope["rootRawSha"]!=="string"||!hex.test(scope["rootRawSha"]))return null;
    const owner=uri(scope["ownerUri"]),root=uri(scope["rootUri"]),rootCreate=uri(scope["rootCreateUri"]),author=uri(scope["authorUri"]);
    if(!owner||!root||!rootCreate||!author||root.href===rootCreate.href||!root.href.startsWith(owner.href+"/")||
      !rootCreate.href.startsWith(owner.href+"/")||root.origin!==owner.origin||author.origin===owner.origin||
      scope["parentUri"]!==root.href||!["public-only","public-followers"].includes(String(scope["audienceMode"])))return null;
    const followers=scope["audienceMode"]==="public-followers"?uri(scope["followersUri"]):null;
    if(scope["audienceMode"]==="public-followers"?(!followers||followers.href!==owner.href+"/followers"):scope["followersUri"]!==null)return null;
    const {version,rootCreateUri,epoch,rootRawSha,audienceMode,followersUri,...base}=input.scope;
    const classified=await classifyManagedOriginalCreateProofInternal({...input,scope:base},fetchFresh,{followers:followers?.href??null});
    return classified?.grade==="exact-original-jcs"?{...classified.evidence,version,rootCreateUri,epoch,rootRawSha,audienceMode,followersUri}:null;
  }catch{return null;}
}
