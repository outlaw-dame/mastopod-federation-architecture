import type { AtProfileConsentState } from './PostgresAtProfileConsentFence.js';

export interface AtProfileWithdrawalStore {
  read(did: string): Promise<AtProfileConsentState | null>;
  acknowledgePurge(state: AtProfileConsentState): Promise<boolean>;
}
export interface AtProfileProjectionPurger {
  content: { deleteByAuthor(author: { did: string }): Promise<void> };
  authors: { deleteByDid(did: string): Promise<void> };
}
export type WithdrawalReconciliation = 'no_pending' | 'acknowledged' | 'superseded';

/**
 * Candidate reconciliation of one durable withdrawal, not a consumer or a
 * disclosure authority. Both projections must return complete receipts.
 * A newer state invalidates the acknowledgement; the caller may retry later.
 * This does not fence a concurrent content writer or independently establish
 * current origin eligibility. No live routes or scheduling are added here.
 */
export async function reconcileAtProfileWithdrawal(
  did: string,
  store: AtProfileWithdrawalStore,
  purger: AtProfileProjectionPurger,
): Promise<WithdrawalReconciliation> {
  if (typeof did !== 'string' || Buffer.byteLength(did)>2048 || !/^did:[a-z]+:[A-Za-z0-9._:%-]+$/u.test(did)) {
    throw new Error('Invalid profile reconciliation identity');
  }
  const state=await store.read(did);
  if (state === null) return 'no_pending';
  if (state.did !== did || typeof state.purge_pending !== 'boolean' ||
      !/^[234567abcdefghij][234567abcdefghijklmnopqrstuvwxyz]{12}$/u.test(state.revision) ||
      !/^[1-9][0-9]{0,18}$/u.test(state.generation)) {
    throw new Error('Invalid profile reconciliation state');
  }
  if (!state.purge_pending) return 'no_pending';
  // Freeze the exact receipt identity before performing projection work.
  const snapshot=Object.freeze({...state});
  await purger.content.deleteByAuthor({did});
  await purger.authors.deleteByDid(did);
  return await store.acknowledgePurge(snapshot) ? 'acknowledged' : 'superseded';
}
