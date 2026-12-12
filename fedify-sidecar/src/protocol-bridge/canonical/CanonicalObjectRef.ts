export interface CanonicalObjectRef {
  canonicalObjectId: string;
  atUri?: string | null;
  cid?: string | null;
  activityPubObjectId?: string | null;
  canonicalUrl?: string | null;
  /**
   * Set at projection time for a remote Bluesky post with no ActivityPub
   * copy (its author is not bridged): ActivityPub projectors send nothing for it.
   */
  onlyOnAtproto?: boolean;
}

export function canonicalObjectIdentityKey(ref: CanonicalObjectRef): string {
  return ref.atUri ?? ref.activityPubObjectId ?? ref.canonicalUrl ?? ref.canonicalObjectId;
}
