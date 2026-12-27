import { describe, expect, it } from 'vitest';

import { assertScopeRegistered } from '../OAuthAuthorizationServer.js';
import { OAuthError } from '../OAuthErrors.js';

function errorOf(fn: () => void): OAuthError | undefined {
  try {
    fn();
  } catch (error) {
    return error as OAuthError;
  }
  return undefined;
}

describe('PAR scope must be registered in client metadata', () => {
  const registered = 'atproto repo:app.bsky.feed.post blob:image/* transition:generic';

  it('accepts the registered scopes or a subset of them', () => {
    expect(() => assertScopeRegistered(registered, registered)).not.toThrow();
    expect(() => assertScopeRegistered('atproto repo:app.bsky.feed.post', registered)).not.toThrow();
    expect(() => assertScopeRegistered('  atproto   blob:image/* ', registered)).not.toThrow();
  });

  it('refuses a scope the client did not register', () => {
    for (const extra of ['transition:chat.bsky', 'identity:*', 'repo:*', 'blob:*/*', 'repo:app.bsky.feed.post?action=delete']) {
      const error = errorOf(() => assertScopeRegistered(`atproto ${extra}`, registered));
      expect(error).toBeInstanceOf(OAuthError);
      expect(error).toMatchObject({ code: 'invalid_scope' });
    }
  });

  it('refuses a client whose metadata registers no scope or no atproto scope', () => {
    expect(errorOf(() => assertScopeRegistered('atproto', undefined))).toMatchObject({ code: 'invalid_client' });
    expect(errorOf(() => assertScopeRegistered('atproto', ''))).toMatchObject({ code: 'invalid_client' });
    expect(errorOf(() => assertScopeRegistered('atproto', 'transition:generic'))).toMatchObject({ code: 'invalid_client' });
  });
});
