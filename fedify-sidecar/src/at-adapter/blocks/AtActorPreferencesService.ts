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
 * sources, and the Pod sets the labelers chosen in Settings (setLabelers),
 * which is not announced back.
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
}

export class RedisAtActorPreferencesStore implements AtActorPreferencesStore {
  public constructor(
    private readonly redis: { get(key: string): Promise<string | null>; set(key: string, value: string): Promise<unknown> },
    private readonly prefix = 'at:prefs:',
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
      const kept = caller.scope === 'full'
        ? []
        : ((await this.deps.store.get(binding.atprotoDid)) ?? []).filter((pref) => !visibleTo(caller.scope, pref));
      await this.deps.store.put(binding.atprotoDid, [...kept, ...next]);
    });
    await this.announce(binding);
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
      return { did, items: applied.items, changed: true };
    });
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
