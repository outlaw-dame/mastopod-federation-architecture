/**
 * The token in an Authorization header, and whether it came under the DPoP scheme.
 *
 * ATProto OAuth clients send `Authorization: DPoP <token>` (RFC 9449 section 7.1); password sessions send
 * `Authorization: Bearer <token>`. A DPoP-bound token sent as Bearer is still taken when its proof is there, as
 * before. The scheme's name is case-insensitive (RFC 9110 section 11.1).
 */
export function parseAuthorizationHeader(header: string | undefined): { token: string; dpop: boolean } | null {
  const match = /^(bearer|dpop) +(\S+) *$/i.exec(header ?? '');
  if (!match) return null;
  return { token: match[2] as string, dpop: (match[1] as string).toLowerCase() === 'dpop' };
}
