import { describe, expect, it } from 'vitest';
import { DEV_AT_SESSION_SECRET, resolveAtSessionSecret } from './AtSessionSecret.js';

describe('resolveAtSessionSecret', () => {
  const real = 'a-real-session-secret-of-at-least-32-chars';

  it('refuses to start in production without a real secret of at least 32 characters', () => {
    expect(() => resolveAtSessionSecret({ secret: undefined, nodeEnv: 'production' })).toThrow(/AT_SESSION_SECRET is not set/);
    expect(() => resolveAtSessionSecret({ secret: '', nodeEnv: 'production' })).toThrow(/AT_SESSION_SECRET/);
    expect(() => resolveAtSessionSecret({ secret: 'short', nodeEnv: 'production' })).toThrow(/at least 32/);
    expect(() => resolveAtSessionSecret({ secret: DEV_AT_SESSION_SECRET, nodeEnv: 'production' })).toThrow(/development value/);
    expect(resolveAtSessionSecret({ secret: real, nodeEnv: 'production' })).toEqual({ secret: real, usingDevFallback: false });
  });

  it('keeps the development fallback outside production', () => {
    expect(resolveAtSessionSecret({ secret: undefined, nodeEnv: 'development' })).toEqual({
      secret: DEV_AT_SESSION_SECRET,
      usingDevFallback: true,
    });
    expect(resolveAtSessionSecret({ secret: '', nodeEnv: undefined }).usingDevFallback).toBe(true);
    expect(resolveAtSessionSecret({ secret: real, nodeEnv: 'test' })).toEqual({ secret: real, usingDevFallback: false });
    expect(() => resolveAtSessionSecret({ secret: 'short', nodeEnv: 'development' })).toThrow(/at least 32/);
  });
});
