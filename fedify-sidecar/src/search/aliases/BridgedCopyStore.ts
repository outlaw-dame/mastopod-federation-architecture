/**
 * Where a bridge has copied a post onto the other network, keyed by the
 * original, so our users' interactions with the original can be sent to that
 * copy there (a repost of Dave's fediverse post becomes, on Bluesky, a repost
 * of Bridgy's copy of it).
 *
 * The search writer records a copy when it indexes one; the protocol bridge
 * reads it when it projects an interaction. Entries expire after 30 days of
 * not being seen again; a copy we never saw is found per account instead
 * (BridgedAccountChecker).
 */

export type OriginalRef = { protocol: 'ap' | 'at'; id: string };
export type CopyRef = { protocol: 'ap' | 'at'; uri: string; cid?: string };

export interface BridgedCopyStore {
  setCopy(original: OriginalRef, copy: CopyRef): Promise<void>;
  getCopy(original: OriginalRef): Promise<CopyRef | null>;
  removeCopy(original: OriginalRef, copyUri: string): Promise<void>;
  /** Remember that an account is bridged to the other network, seen from one of its copies. */
  markAccountBridged(account: OriginalRef): Promise<void>;
  isAccountMarkedBridged(account: OriginalRef): Promise<boolean>;
}

const COPY_TTL_SECONDS = 30 * 24 * 60 * 60;
const ACCOUNT_TTL_SECONDS = 7 * 24 * 60 * 60;

const copyKey = (original: OriginalRef) => `bridge:copy:of:${original.protocol}:${original.id}`;
const accountKey = (account: OriginalRef) => `bridge:account:${account.protocol}:${account.id}`;

function parseCopy(raw: string | null | undefined): CopyRef | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<CopyRef>;
    if ((value.protocol === 'ap' || value.protocol === 'at') && typeof value.uri === 'string') {
      return {
        protocol: value.protocol,
        uri: value.uri,
        ...(typeof value.cid === 'string' ? { cid: value.cid } : {}),
      };
    }
  } catch {
    // A damaged entry is treated as absent.
  }
  return null;
}

export class RedisBridgedCopyStore implements BridgedCopyStore {
  constructor(private readonly redis: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, ...args: (string | number)[]): Promise<unknown>;
    del?(key: string): Promise<unknown>;
  }) {}

  async setCopy(original: OriginalRef, copy: CopyRef): Promise<void> {
    await this.redis.set(copyKey(original), JSON.stringify(copy), 'EX', COPY_TTL_SECONDS);
  }

  async getCopy(original: OriginalRef): Promise<CopyRef | null> {
    return parseCopy(await this.redis.get(copyKey(original)));
  }

  async removeCopy(original: OriginalRef, copyUri: string): Promise<void> {
    const current = await this.getCopy(original);
    if (current?.uri !== copyUri) return;
    if (this.redis.del) await this.redis.del(copyKey(original));
    else await this.redis.set(copyKey(original), '', 'EX', 1);
  }

  async markAccountBridged(account: OriginalRef): Promise<void> {
    await this.redis.set(accountKey(account), '1', 'EX', ACCOUNT_TTL_SECONDS);
  }

  async isAccountMarkedBridged(account: OriginalRef): Promise<boolean> {
    return (await this.redis.get(accountKey(account))) === '1';
  }
}

export class InMemoryBridgedCopyStore implements BridgedCopyStore {
  private readonly copies = new Map<string, CopyRef>();
  private readonly accounts = new Set<string>();

  async setCopy(original: OriginalRef, copy: CopyRef): Promise<void> {
    this.copies.set(copyKey(original), copy);
  }

  async getCopy(original: OriginalRef): Promise<CopyRef | null> {
    return this.copies.get(copyKey(original)) ?? null;
  }

  async removeCopy(original: OriginalRef, copyUri: string): Promise<void> {
    if (this.copies.get(copyKey(original))?.uri === copyUri) this.copies.delete(copyKey(original));
  }

  async markAccountBridged(account: OriginalRef): Promise<void> {
    this.accounts.add(accountKey(account));
  }

  async isAccountMarkedBridged(account: OriginalRef): Promise<boolean> {
    return this.accounts.has(accountKey(account));
  }
}

/** The original a document id names: at:<uri> or ap:<id>; other ids (our own posts) name none here. */
export function originalRefOfDocId(docId: string): OriginalRef | null {
  if (docId.startsWith('at:at://')) return { protocol: 'at', id: docId.slice(3) };
  if (docId.startsWith('ap:https://')) return { protocol: 'ap', id: docId.slice(3) };
  return null;
}
