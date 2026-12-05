import { describe, expect, it } from 'vitest';
import {
  AtSessionSecretError,
  DEV_AT_SESSION_SECRET,
  resolveAtSessionSecret,
} from './AtSessionSecret.js';

const STRONG = 'k'.repeat(48);

describe('resolveAtSessionSecret', () => {
  it('refuses a missing secret in production', () => {
    expect(() =>
      resolveAtSessionSecret({ secret: undefined, nodeEnv: 'production', localFixture: false }),
    ).toThrow(AtSessionSecretError);
    expect(() =>
      resolveAtSessionSecret({ secret: '', nodeEnv: 'production', localFixture: false }),
    ).toThrow(AtSessionSecretError);
  });

  it('refuses a missing secret outside production when real accounts are served', () => {
    for (const nodeEnv of ['development', 'test', 'staging']) {
      expect(() =>
        resolveAtSessionSecret({ secret: '', nodeEnv, localFixture: false }),
      ).toThrow(AtSessionSecretError);
    }
  });

  it('refuses a missing secret in production even with the local fixture', () => {
    expect(() =>
      resolveAtSessionSecret({ secret: '', nodeEnv: 'production', localFixture: true }),
    ).toThrow(AtSessionSecretError);
  });

  it('refuses the public development value whenever it is not the local fixture', () => {
    expect(() =>
      resolveAtSessionSecret({ secret: DEV_AT_SESSION_SECRET, nodeEnv: 'production', localFixture: false }),
    ).toThrow(/public development value/);
    expect(() =>
      resolveAtSessionSecret({ secret: DEV_AT_SESSION_SECRET, nodeEnv: 'development', localFixture: false }),
    ).toThrow(/public development value/);
    expect(() =>
      resolveAtSessionSecret({ secret: DEV_AT_SESSION_SECRET, nodeEnv: 'production', localFixture: true }),
    ).toThrow(/public development value/);
  });

  it('refuses secrets shorter than 32 bytes', () => {
    expect(() =>
      resolveAtSessionSecret({ secret: 'short-secret', nodeEnv: 'production', localFixture: false }),
    ).toThrow(/at least 32 bytes/);
  });

  it('accepts a private secret of at least 32 bytes', () => {
    expect(resolveAtSessionSecret({ secret: STRONG, nodeEnv: 'production', localFixture: false })).toBe(STRONG);
  });

  it('allows the development default only for the local fixture outside production', () => {
    expect(resolveAtSessionSecret({ secret: '', nodeEnv: 'development', localFixture: true })).toBe(
      DEV_AT_SESSION_SECRET,
    );
  });
});
