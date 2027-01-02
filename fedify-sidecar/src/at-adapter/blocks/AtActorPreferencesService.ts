/**
 * app.bsky.actor.getPreferences / putPreferences for accounts hosted here.
 *
 * On Bluesky the PDS keeps an account's preferences (labelers, content-label
 * settings, muted words, feeds, ...) privately: they are not repo records and
 * nobody but the account reads them. This PDS does not proxy app.bsky.* to an
 * AppView, so it keeps them itself, per account, server side (Redis), never
 * public.
 *
 * Validation follows the Bluesky PDS: an array of objects, each with a $type in
 * the app.bsky namespace; bounded in count and size. An app-password session
 * (scope app_password_restricted) neither sees nor changes
 * app.bsky.actor.defs#personalDetailsPref (kept as it was on put).
 *
 * ActivityPods keeps its Settings in step: a put from an ATProto app is
 * announced (preferences.updated) so the Pod can sync labelers into its trust
 * sources, and the Pod sets the labelers chosen in Settings (setLabelers)
 * and the label preferences (setModerationPreferences), neither announced back.
 *
 * Adult content is turned on only on the Pod's own website: the Pod's last
 * pushed adultContentEnabled is kept beside the preferences, and a put from an
 * app that turns adult content on while the Pod has it off is stored as off.
 * Turning it off from an app is kept and announced.
 */

import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';
import { sanitizeJsonValue, SafeJsonError } from '../../utils/safe-json.js';
import { isValidDid } from '../identity/HandleResolutionReader.js';
import { isLocallyHostedBinding, type AtBlockChangeNotifier } from './AtBlockRelationService.js';
import {
  applySavedFeedChange,
  savedFeedsOf,
  SavedFeedError,
  validateSavedFeedChange,
  type SavedFeed,
} from './AtSavedFeeds.js';

export const PERSONAL_DETAILS_PREF = 'app.bsky.actor.defs#personalDetailsPref';
export const LABELERS_PREF = 'app.bsky.actor.defs#labelersPref';
const PREF_TYPE_RE = /^app\.bsky\.[a-zA-Z][a-zA-Z0-9]*(\.[a-zA-Z][a-zA-Z0-9]*)*#[a-zA-Z][a-zA-Z0-9]*$/u;
const MAX_PREFERENCES = 200;
const MAX_BYTES = 128 * 1024;
const MAX_LABELERS = 100;
export const CONTENT_LABEL_PREF = 'app.bsky.actor.defs#contentLabelPref';
export const ADULT_CONTENT_PREF = 'app.bsky.actor.defs#adultContentPref';
export const MUTED_WORDS_PREF = 'app.bsky.actor.defs#mutedWordsPref';
// The Pod's keyword filters, shared with Bluesky apps only while the owner has sharing on (lexicon: mutedWord).
const MAX_MUTED_WORDS = 1000;
const MAX_MUTED_WORD_CHARS = 10000;
const MUTED_WORD_TARGETS = new Set(['content', 'tag']);
const MUTED_WORD_ACTOR_TARGETS = new Set(['all', 'exclude-following']);
const MUTED_WORD_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/u;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/u;
// The Pod keeps at most 150 label preferences and also sends Bluesky's legacy copies of the three global adult
// labels (nsfw, suggestive, gore), so a full list from Settings is up to 153 items.
const MAX_CONTENT_LABEL_PREFS = 160;
const LABEL_VALUE_RE = /^[a-z!][a-z0-9-]{0,127}$/u;
const LABEL_VISIBILITIES = new Set(['ignore', 'warn', 'hide']);

/** What the Pod last set for an account, kept beside its preferences (never shown to apps). */
export interface AtPodModerationState {
  adultContentEnabled: boolean;
  updatedAt: string;
}

export type AtPreferences = Array<Record<string, unknown>>;

export class AtPreferencesError extends Error {
  public constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AtPreferencesError';
  }
}

export interface AtActorPreferencesStore {
  get(did: string): Promise<AtPreferences | null>;
  put(did: string, preferences: AtPreferences): Promise<void>;
  /** The Pod's last pushed moderation settings; without these, adult content counts as off at the Pod. */
  getPodModeration?(did: string): Promise<AtPodModerationState | null>;
  putPodModeration?(did: string, state: AtPodModerationState): Promise<void>;
}

function parsePodModeration(raw: string | null | undefined): AtPodModerationState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || typeof parsed.adultContentEnabled !== 'boolean') return null;
    return { adultContentEnabled: parsed.adultContentEnabled, updatedAt: String(parsed.updatedAt ?? '') };
  } catch {
    return null;
  }
}

export class InMemoryAtActorPreferencesStore implements AtActorPreferencesStore {
  private readonly values = new Map<string, string>();

  async get(did: string): Promise<AtPreferences | null> {
    const raw = this.values.get(did);
    return raw ? (JSON.parse(raw) as AtPreferences) : null;
  }

  async put(did: string, preferences: AtPreferences): Promise<void> {
    this.values.set(did, JSON.stringify(preferences));
  }

  private readonly podModeration = new Map<string, string>();

  async getPodModeration(did: string): Promise<AtPodModerationState | null> {
    return parsePodModeration(this.podModeration.get(did));
  }

  async putPodModeration(did: string, state: AtPodModerationState): Promise<void> {
    this.podModeration.set(did, JSON.stringify(state));
  }
}

export class RedisAtActorPreferencesStore implements AtActorPreferencesStore {
  public constructor(
    private readonly redis: { get(key: string): Promise<string | null>; set(key: string, value: string): Promise<unknown> },
    private readonly prefix = 'at:prefs:',
    private readonly podModerationPrefix = 'at:prefs-pod:',
  ) {}

  async get(did: string): Promise<AtPreferences | null> {
    const raw = await this.redis.get(`${this.prefix}${did}`);
    if (!raw) return null;
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as AtPreferences) : null;
    } catch {
      return null;
    }
  }

  async put(did: string, preferences: AtPreferences): Promise<void> {
    await this.redis.set(`${this.prefix}${did}`, JSON.stringify(preferences));
  }

  async getPodModeration(did: string): Promise<AtPodModerationState | null> {
    return parsePodModeration(await this.redis.get(`${this.podModerationPrefix}${did}`));
  }

  async putPodModeration(did: string, state: AtPodModerationState): Promise<void> {
    await this.redis.set(`${this.podModerationPrefix}${did}`, JSON.stringify(state));
  }
}

export interface AtPreferencesCaller {
  canonicalAccountId: string;
  did: string;
  scope: 'full' | 'app_password_restricted';
}

export interface AtActorPreferencesServiceDeps {
  store: AtActorPreferencesStore;
  identityRepo: {
    getByCanonicalAccountId(id: string): Promise<IdentityBinding | null>;
    getByAtprotoDid(did: string): Promise<IdentityBinding | null>;
  };
  notifier?: AtBlockChangeNotifier;
  /** Told of each feed that an account newly saves (follows), for trending feeds. */
  onFeedFollowed?: (did: string, uri: string) => void;
  logger?: { warn(message: string, meta?: Record<string, unknown>): void };
  now?: () => Date;
  /** Defaults only for a previously uninitialized account preference record. */
  defaultLabelers?: readonly string[];
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function prefType(pref: Record<string, unknown>): string {
  return typeof pref['$type'] === 'string' ? (pref['$type'] as string) : '';
}

function visibleTo(scope: AtPreferencesCaller['scope'], pref: Record<string, unknown>): boolean {
  return scope === 'full' || prefType(pref) !== PERSONAL_DETAILS_PREF;
}

/** Validate a preferences array as putPreferences receives it. */
export function validatePreferences(input: unknown): AtPreferences {
  if (!Array.isArray(input)) {
    throw new AtPreferencesError(400, 'InvalidRequest', 'preferences must be an array');
  }
  if (input.length > MAX_PREFERENCES) {
    throw new AtPreferencesError(400, 'InvalidRequest', `At most ${MAX_PREFERENCES} preferences are accepted`);
  }
  let sanitized: unknown;
  try {
    sanitized = sanitizeJsonValue(input, {
      maxBytes: MAX_BYTES,
      maxDepth: 12,
      maxNodes: 20_000,
      maxArrayLength: 2_000,
      maxObjectKeys: 200,
    });
  } catch (error) {
    if (error instanceof SafeJsonError) {
      throw new AtPreferencesError(400, 'InvalidRequest', `preferences are too large or not plain JSON: ${error.message}`);
    }
    throw error;
  }
  const preferences = sanitized as unknown[];
  for (const pref of preferences) {
    if (!pref || typeof pref !== 'object' || Array.isArray(pref)) {
      throw new AtPreferencesError(400, 'InvalidRequest', 'Every preference must be an object');
    }
    const type = prefType(pref as Record<string, unknown>);
    if (!type) throw new AtPreferencesError(400, 'InvalidRequest', 'Preference is missing a $type');
    if (!PREF_TYPE_RE.test(type)) {
      throw new AtPreferencesError(400, 'InvalidRequest', 'Some preferences are not in the app.bsky namespace');
    }
  }
  if (Buffer.byteLength(JSON.stringify(preferences), 'utf8') > MAX_BYTES) {
    throw new AtPreferencesError(400, 'InvalidRequest', `preferences exceed ${MAX_BYTES} bytes`);
  }
  return preferences as AtPreferences;
}

/** The Pod's label preferences, validated: contentLabelPref items as Bluesky writes them (legacy "show" is ignore). */
/**
 * The muted words the Pod sends ({ items: mutedWord[] }), checked as the lexicon describes them: a value, its
 * targets (content, tag), optionally who it applies to (all, exclude-following), an id and when it ends.
 */
function isPodMutedWord(item: Record<string, unknown>): boolean {
  return typeof item['id'] === 'string' && item['id'].startsWith('apods-');
}

export function validateMutedWords(input: unknown): Array<Record<string, unknown>> {
  const record = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : null;
  const items = record ? record['items'] : undefined;
  if (!Array.isArray(items)) throw new AtPreferencesError(400, 'InvalidRequest', 'items must be a list of muted words');
  if (items.length > MAX_MUTED_WORDS) {
    throw new AtPreferencesError(400, 'InvalidRequest', `at most ${MAX_MUTED_WORDS} muted words`);
  }
  return items.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new AtPreferencesError(400, 'InvalidRequest', 'each muted word must be an object');
    }
    const word = item as Record<string, unknown>;
    const value = typeof word['value'] === 'string' ? word['value'].trim() : '';
    if (!value || value.length > MAX_MUTED_WORD_CHARS) {
      throw new AtPreferencesError(400, 'InvalidRequest', 'each muted word needs a value');
    }
    const targets = Array.isArray(word['targets']) ? word['targets'] : ['content', 'tag'];
    if (targets.length === 0 || targets.some((target) => typeof target !== 'string' || !MUTED_WORD_TARGETS.has(target))) {
      throw new AtPreferencesError(400, 'InvalidRequest', 'targets must be content and/or tag');
    }
    const out: Record<string, unknown> = { value, targets: [...new Set(targets as string[])] };

    // The Pod names each of its words apods-...: that is how its words are told from the ones apps muted.
    if (typeof word['id'] !== 'string' || !MUTED_WORD_ID_RE.test(word['id']) || !isPodMutedWord(word)) {
      throw new AtPreferencesError(400, 'InvalidRequest', 'each muted word needs an id starting apods-');
    }
    out['id'] = word['id'];
    if (word['actorTarget'] !== undefined) {
      if (typeof word['actorTarget'] !== 'string' || !MUTED_WORD_ACTOR_TARGETS.has(word['actorTarget'])) {
        throw new AtPreferencesError(400, 'InvalidRequest', 'actorTarget must be all or exclude-following');
      }
      out['actorTarget'] = word['actorTarget'];
    }
    if (word['expiresAt'] !== undefined) {
      if (typeof word['expiresAt'] !== 'string' || !ISO_DATE_RE.test(word['expiresAt'])) {
        throw new AtPreferencesError(400, 'InvalidRequest', 'expiresAt must be a date and time');
      }
      out['expiresAt'] = word['expiresAt'];
    }
    return out;
  });
}

export function validateModerationPreferences(input: unknown): {
  contentLabelPrefs: AtPreferences;
  adultContentEnabled: boolean;
} {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
  const items = body['contentLabelPrefs'];
  if (!Array.isArray(items) || items.length > MAX_CONTENT_LABEL_PREFS) {
    throw new AtPreferencesError(
      400,
      'InvalidRequest',
      `contentLabelPrefs must be an array of at most ${MAX_CONTENT_LABEL_PREFS} items`,
    );
  }
  if (typeof body['adultContentEnabled'] !== 'boolean') {
    throw new AtPreferencesError(400, 'InvalidRequest', 'adultContentEnabled must be a boolean');
  }
  // One item per (labeler, label); a later one replaces an earlier one, as Bluesky's agent reads them.
  const byKey = new Map<string, Record<string, unknown>>();
  for (const item of items as unknown[]) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new AtPreferencesError(400, 'InvalidRequest', 'Every contentLabelPref must be an object');
    }
    const record = item as Record<string, unknown>;
    if (record['$type'] !== undefined && record['$type'] !== CONTENT_LABEL_PREF) {
      throw new AtPreferencesError(400, 'InvalidRequest', `Every item must be a ${CONTENT_LABEL_PREF}`);
    }
    const label = record['label'];
    if (typeof label !== 'string' || !LABEL_VALUE_RE.test(label)) {
      throw new AtPreferencesError(400, 'InvalidRequest', 'A contentLabelPref has an invalid label');
    }
    const visibility = record['visibility'] === 'show' ? 'ignore' : record['visibility'];
    if (typeof visibility !== 'string' || !LABEL_VISIBILITIES.has(visibility)) {
      throw new AtPreferencesError(400, 'InvalidRequest', 'visibility must be ignore, warn or hide');
    }
    const labelerDid = record['labelerDid'];
    if (labelerDid !== undefined && labelerDid !== null && (typeof labelerDid !== 'string' || !isValidDid(labelerDid))) {
      throw new AtPreferencesError(400, 'InvalidRequest', 'labelerDid must be a DID');
    }
    const pref: Record<string, unknown> = { $type: CONTENT_LABEL_PREF, label, visibility };
    if (typeof labelerDid === 'string') pref['labelerDid'] = labelerDid;
    const key = `${typeof labelerDid === 'string' ? labelerDid : ''} ${label}`;
    byKey.delete(key);
    byKey.set(key, pref);
  }
  return { contentLabelPrefs: [...byKey.values()], adultContentEnabled: body['adultContentEnabled'] as boolean };
}

/** The labeler DIDs named by a labelersPref. */
export function labelerDidsOf(preferences: AtPreferences): string[] {
  const dids = new Set<string>();
  for (const pref of preferences) {
    if (prefType(pref) !== LABELERS_PREF || !Array.isArray(pref['labelers'])) continue;
    for (const labeler of pref['labelers'] as unknown[]) {
      const did = labeler && typeof labeler === 'object' ? (labeler as Record<string, unknown>)['did'] : null;
      if (typeof did === 'string' && isValidDid(did)) dids.add(did);
    }
  }
  return [...dids];
}

export class AtActorPreferencesService {
  private readonly now: () => Date;
  private readonly defaultLabelers: readonly string[];

  public constructor(private readonly deps: AtActorPreferencesServiceDeps) {
    this.now = deps.now ?? (() => new Date());
    const defaults = deps.defaultLabelers ?? [];
    if (defaults.length > MAX_LABELERS || defaults.some(did => !isValidDid(did)) || new Set(defaults).size !== defaults.length) {
      throw Error("Invalid default labeler set");
    }
    this.defaultLabelers = [...defaults];
  }

  /** app.bsky.actor.getPreferences for the caller (an account hosted here). */
  async getPreferences(caller: AtPreferencesCaller): Promise<{ preferences: AtPreferences }> {
    const binding = await this.requireCaller(caller);
    const stored = await this.readEffectivePreferences(binding.atprotoDid);
    return { preferences: stored.filter((pref) => visibleTo(caller.scope, pref)) };
  }

  /** app.bsky.actor.putPreferences: replaces the caller's preferences. */
  async putPreferences(caller: AtPreferencesCaller, input: unknown): Promise<void> {
    const binding = await this.requireCaller(caller);
    const next = validatePreferences(input);
    if (caller.scope !== 'full' && next.some((pref) => prefType(pref) === PERSONAL_DETAILS_PREF)) {
      throw new AtPreferencesError(400, 'InvalidRequest', 'Do not have authorization to set preferences.');
    }
    // In the same per-account queue as the Pod's changes, so a saved-feed or labeler change that read the
    // preferences before this write can't put the older list back over it.
    await this.serialized(binding.atprotoDid, async () => {
      const before = await this.deps.store.get(binding.atprotoDid);
      const kept = caller.scope === 'full' ? [] : (before ?? []).filter((pref) => !visibleTo(caller.scope, pref));
      await this.deps.store.put(binding.atprotoDid, [...kept, ...(await this.guardAdultContent(binding.atprotoDid, next))]);
      // An app's first list holds the feeds it gives everyone, which nobody chose.
      if (before && savedFeedsOf(before).stored) this.tellFollowed(binding.atprotoDid, savedFeedsOf(before).items, savedFeedsOf(next).items);
    });
    await this.announce(binding);
  }

  /**
   * Internal (ActivityPods): the preferences an account that moves here had on its old server, before it is active.
   * As with a put from an app, adult content is not turned on past the Pod's own setting. The Pod is told once the
   * account is active (announceImported), since it reads them by the account's binding.
   */
  async importPreferences(did: string, input: unknown): Promise<{ count: number }> {
    if (!isValidDid(did)) throw new AtPreferencesError(400, 'InvalidRequest', 'did must be a DID');
    const next = validatePreferences(input);
    await this.serialized(did, async () => this.deps.store.put(did, await this.guardAdultContent(did, next)));
    return { count: next.length };
  }

  /** Internal (ActivityPods): the account that moved here is active, so the Pod may read what it brought. */
  async announceImported(canonicalAccountId: string): Promise<void> {
    await this.announce(await this.requireHostedAccount(canonicalAccountId));
  }

  /** Internal (ActivityPods): the full preferences of an account. */
  async getForAccount(canonicalAccountId: string): Promise<{ did: string; preferences: AtPreferences; labelers: string[] }> {
    const binding = await this.requireHostedAccount(canonicalAccountId);
    const preferences = await this.readEffectivePreferences(binding.atprotoDid);
    return { did: binding.atprotoDid, preferences, labelers: labelerDidsOf(preferences) };
  }

  /**
   * Internal (ActivityPods Settings): set the subscribed labelers, keeping
   * every other preference. Not announced back (the Pod is the origin).
   */
  async setLabelers(canonicalAccountId: string, dids: unknown): Promise<{ did: string; labelers: string[]; changed: boolean }> {
    const binding = await this.requireHostedAccount(canonicalAccountId);
    if (!Array.isArray(dids) || dids.length > MAX_LABELERS || dids.some((did) => typeof did !== 'string' || !isValidDid(did))) {
      throw new AtPreferencesError(400, 'InvalidRequest', `labelers must be an array of at most ${MAX_LABELERS} DIDs`);
    }
    const labelers = [...new Set(dids as string[])];
    return this.serialized(binding.atprotoDid, async () => {
      const current = await this.readEffectivePreferences(binding.atprotoDid);
      const before = labelerDidsOf(current);
      const changed = before.length !== labelers.length || before.some((did) => !labelers.includes(did));
      if (changed) {
        const others = current.filter((pref) => prefType(pref) !== LABELERS_PREF);
        // Persist an explicit empty selection rather than silently reapplying defaults.
        const next = [...others, { $type: LABELERS_PREF, labelers: labelers.map((did) => ({ did })) }];
        await this.deps.store.put(binding.atprotoDid, next);
      }
      return { did: binding.atprotoDid, labelers, changed };
    });
  }

  /**
   * Internal (ActivityPods Settings): the label preferences. Replaces the account's contentLabelPref items and its
   * adultContentPref, keeping every other preference, and keeps adultContentEnabled as the Pod's value (an app
   * may not turn adult content on past it). Not announced back (the Pod is the origin).
   */
  async setModerationPreferences(
    canonicalAccountId: string,
    input: unknown,
  ): Promise<{ did: string; contentLabelPrefs: number; adultContentEnabled: boolean; changed: boolean }> {
    const binding = await this.requireHostedAccount(canonicalAccountId);
    const { contentLabelPrefs, adultContentEnabled } = validateModerationPreferences(input);
    const did = binding.atprotoDid;
    return this.serialized(did, async () => {
      const current = await this.readEffectivePreferences(did);
      const isModeration = (pref: Record<string, unknown>) =>
        prefType(pref) === CONTENT_LABEL_PREF || prefType(pref) === ADULT_CONTENT_PREF;
      const next = validatePreferences([
        ...current.filter((pref) => !isModeration(pref)),
        ...contentLabelPrefs,
        { $type: ADULT_CONTENT_PREF, enabled: adultContentEnabled },
      ]);
      await this.deps.store.putPodModeration?.(did, { adultContentEnabled, updatedAt: this.now().toISOString() });
      const before = JSON.stringify(current.filter(isModeration));
      const changed = before !== JSON.stringify(next.filter(isModeration));
      if (changed) await this.deps.store.put(did, next);
      return { did, contentLabelPrefs: contentLabelPrefs.length, adultContentEnabled, changed };
    });
  }

  /**
   * Internal (ActivityPods Settings): the owner's keyword filters, while they share them with other apps. Replaces
   * the Pod's muted words (app.bsky.actor.defs#mutedWord, ids starting apods-) with `items`; [] takes them away
   * when sharing is turned off. Words the account's Bluesky apps muted themselves are kept, as is every other
   * preference; not announced back (the Pod is the origin).
   */
  async setMutedWords(
    canonicalAccountId: string,
    input: unknown,
  ): Promise<{ did: string; mutedWords: number; changed: boolean }> {
    const binding = await this.requireHostedAccount(canonicalAccountId);
    const items = validateMutedWords(input);
    const did = binding.atprotoDid;
    return this.serialized(did, async () => {
      const current = await this.readEffectivePreferences(did);
      const isMutedWords = (pref: Record<string, unknown>) => prefType(pref) === MUTED_WORDS_PREF;
      // Words the account's own Bluesky apps muted are theirs: only the Pod's (ids starting apods-) are replaced.
      const kept = current
        .filter(isMutedWords)
        .flatMap((pref) => (Array.isArray(pref['items']) ? (pref['items'] as unknown[]) : []))
        .filter(
          (item): item is Record<string, unknown> =>
            !!item && typeof item === 'object' && !isPodMutedWord(item as Record<string, unknown>),
        );
      const merged = [...kept, ...items].slice(0, MAX_MUTED_WORDS);
      const next = validatePreferences([
        ...current.filter((pref) => !isMutedWords(pref)),
        ...(merged.length > 0 ? [{ $type: MUTED_WORDS_PREF, items: merged }] : []),
      ]);
      const changed = JSON.stringify(current.filter(isMutedWords)) !== JSON.stringify(next.filter(isMutedWords));
      if (changed) await this.deps.store.put(did, next);
      return { did, mutedWords: items.length, changed };
    });
  }

  /**
   * An app's put may turn adult content off, never on past the Pod: with the Pod's value off (or never pushed),
   * an adultContentPref with enabled true is stored as false. Turning it off also records off as the Pod's value
   * until the Pod pushes again, so a later put can't turn it back on.
   */
  private async guardAdultContent(did: string, preferences: AtPreferences): Promise<AtPreferences> {
    const adult = preferences.filter((pref) => prefType(pref) === ADULT_CONTENT_PREF);
    if (adult.length === 0) return preferences;
    const pod = (await this.deps.store.getPodModeration?.(did)) ?? null;
    const allowed = pod?.adultContentEnabled === true;
    if (allowed && adult.some((pref) => pref['enabled'] !== true)) {
      await this.deps.store.putPodModeration?.(did, { adultContentEnabled: false, updatedAt: this.now().toISOString() });
    }
    if (allowed) return preferences;
    return preferences.map((pref) =>
      prefType(pref) === ADULT_CONTENT_PREF && pref['enabled'] === true ? { ...pref, enabled: false } : pref,
    );
  }

  /** Internal (ActivityPods): the account's saved and pinned feeds (savedFeedsPrefV2, or Bluesky's defaults). */
  async getSavedFeeds(canonicalAccountId: string): Promise<{ did: string; items: SavedFeed[] }> {
    const binding = await this.requireHostedAccount(canonicalAccountId);
    const preferences = await this.readEffectivePreferences(binding.atprotoDid);
    return { did: binding.atprotoDid, items: savedFeedsOf(preferences).items };
  }

  /**
   * Internal (ActivityPods): save, pin, unpin or remove one feed, keeping every
   * other preference. Changes to one account run one at a time here, so two
   * pins at once don't undo each other. Not announced back (the Pod is the origin).
   */
  async updateSavedFeed(canonicalAccountId: string, input: unknown): Promise<{ did: string; items: SavedFeed[]; changed: boolean }> {
    const binding = await this.requireHostedAccount(canonicalAccountId);
    let change;
    try {
      change = validateSavedFeedChange(input);
    } catch (error) {
      throw new AtPreferencesError(400, 'InvalidRequest', errorMessage(error));
    }
    const did = binding.atprotoDid;
    return this.serialized(did, async () => {
      const current = await this.readEffectivePreferences(did);
      let applied;
      try {
        applied = applySavedFeedChange(current, change);
      } catch (error) {
        if (error instanceof SavedFeedError) throw new AtPreferencesError(400, 'InvalidRequest', error.message);
        throw error;
      }
      if (!applied) return { did, items: savedFeedsOf(current).items, changed: false };
      await this.deps.store.put(did, validatePreferences(applied.preferences));
      this.tellFollowed(did, savedFeedsOf(current).items, applied.items);
      return { did, items: applied.items, changed: true };
    });
  }

  /** Never throws: a count that fails doesn't undo a saved feed. */
  private tellFollowed(did: string, before: readonly SavedFeed[], after: readonly SavedFeed[]): void {
    if (!this.deps.onFeedFollowed) return;
    const known = new Set(before.map(({ value }) => value));
    try {
      for (const { type, value } of after) if (type === 'feed' && !known.has(value)) this.deps.onFeedFollowed(did, value);
    } catch (error) {
      this.deps.logger?.warn('[at-preferences] could not count a followed feed', { error: errorMessage(error) });
    }
  }

  private readonly queues = new Map<string, Promise<unknown>>();

  private serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const settled = run.then(() => undefined, () => undefined);
    this.queues.set(key, settled);
    void settled.then(() => {
      if (this.queues.get(key) === settled) this.queues.delete(key);
    });
    return run;
  }

  private async readEffectivePreferences(did: string): Promise<AtPreferences> {
    const stored = await this.deps.store.get(did);
    // A stored empty list or an existing preference record without a labeler
    // field may represent an opt-out in older clients. Do not migrate it.
    if (stored !== null) return stored;
    return this.defaultLabelers.length
      ? [{ $type: LABELERS_PREF, labelers: this.defaultLabelers.map(did => ({ did })) }]
      : [];
  }

  private async announce(binding: IdentityBinding & { atprotoDid: string }): Promise<void> {
    if (!this.deps.notifier) return;
    try {
      await this.deps.notifier.notify({
        event: 'preferences.updated',
        did: binding.atprotoDid,
        canonicalAccountId: binding.canonicalAccountId,
        occurredAt: this.now().toISOString(),
      });
    } catch (error) {
      this.deps.logger?.warn('[at-preferences] could not tell ActivityPods about a preferences change', {
        did: binding.atprotoDid,
        error: errorMessage(error),
      });
    }
  }

  /** The authenticated account (its session names its DID), hosted here. */
  private async requireCaller(caller: AtPreferencesCaller): Promise<IdentityBinding & { atprotoDid: string }> {
    const binding = isValidDid(caller.did) ? await this.deps.identityRepo.getByAtprotoDid(caller.did) : null;
    return this.checkHosted(binding?.atprotoDid === caller.did ? binding : null);
  }

  private async requireHostedAccount(canonicalAccountId: string): Promise<IdentityBinding & { atprotoDid: string }> {
    const id = typeof canonicalAccountId === 'string' ? canonicalAccountId.trim() : '';
    if (!id) throw new AtPreferencesError(400, 'InvalidRequest', 'canonicalAccountId is required');
    return this.checkHosted(await this.deps.identityRepo.getByCanonicalAccountId(id));
  }

  private checkHosted(binding: IdentityBinding | null): IdentityBinding & { atprotoDid: string } {
    if (!binding?.atprotoDid) {
      throw new AtPreferencesError(404, 'AccountNotFound', 'No ATProto account is bound to this account');
    }
    if (!isLocallyHostedBinding(binding)) {
      throw new AtPreferencesError(
        400,
        'InvalidRequest',
        'Linked accounts are no longer supported; migrate the account into this server',
      );
    }
    return binding as IdentityBinding & { atprotoDid: string };
  }
}
