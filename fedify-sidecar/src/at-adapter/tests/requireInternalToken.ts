/**
 * Live proofs call the ActivityPods internal APIs with the token the backend
 * actually runs with. There is deliberately no default: a literal checked into
 * the repository would be a working credential on any backend that forgot to
 * set its own (one such literal was published and is now rejected at startup).
 */
export function requireInternalToken(...names: string[]): string {
  const candidates = names.length > 0 ? names : ['ACTIVITYPODS_TOKEN'];
  for (const name of candidates) {
    const value = (process.env[name] ?? '').trim();
    if (value) return value;
  }
  process.stderr.write(
    `Set ${candidates.join(' or ')} to the backend's internal token ` +
      '(bootstrap-local-dev.sh writes one to fedify-sidecar/.env.local).\n',
  );
  process.exit(2);
}
