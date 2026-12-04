import type { IdentityBinding } from '../../core-domain/identity/IdentityBinding.js';

/**
 * True when an identity binding still points at an outside PDS.
 *
 * Linking outside ATProto accounts (repo kept on another PDS, writes and
 * reads proxied through this server) is retired: accounts are now created in
 * the pod or migrated in. Bindings created before that change stay external
 * until the operator detaches them, so this check is still needed to make
 * sure such a binding is never served or written as if this server hosted
 * its repo.
 */
export function isExternalAtprotoBinding(
  binding: Pick<IdentityBinding, 'atprotoManaged' | 'atprotoSource'> | null | undefined
): boolean {
  if (!binding) return false;
  return binding.atprotoManaged === false || binding.atprotoSource === 'external';
}
