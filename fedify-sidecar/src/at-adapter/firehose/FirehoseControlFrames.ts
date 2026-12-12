/**
 * The two subscribeRepos frames the sidecar makes itself. Every other frame (#commit, #sync, #identity, #account) is
 * made and numbered by the Pod sequencer and forwarded byte for byte.
 *
 * Wire format (https://atproto.com/specs/event-stream): two concatenated DAG-CBOR maps, a header then a body.
 *   - message frame: header {op: 1, t: "#info"}, body {name, message?}
 *   - error frame:   header {op: -1},            body {error, message?}
 * cborg's default map ordering (length first, then bytes) is the DAG-CBOR ordering.
 */

import { encode as encodeCbor } from 'cborg';

/** `#info` names of com.atproto.sync.subscribeRepos. */
export type FirehoseInfoName = 'OutdatedCursor';
/** Error names of com.atproto.sync.subscribeRepos (FutureCursor, ConsumerTooSlow are the lexicon's). */
export type FirehoseErrorName = 'FutureCursor' | 'ConsumerTooSlow';

export function encodeInfoFrame(name: FirehoseInfoName, message?: string): Uint8Array {
  return concat(encodeCbor({ op: 1, t: '#info' }), encodeCbor(message ? { name, message } : { name }));
}

export function encodeErrorFrame(error: FirehoseErrorName, message?: string): Uint8Array {
  return concat(encodeCbor({ op: -1 }), encodeCbor(message ? { error, message } : { error }));
}

function concat(left: Uint8Array, right: Uint8Array): Uint8Array {
  const out = new Uint8Array(left.length + right.length);
  out.set(left, 0);
  out.set(right, left.length);
  return out;
}
