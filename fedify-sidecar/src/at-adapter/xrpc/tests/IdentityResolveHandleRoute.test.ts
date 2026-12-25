import { describe, expect, it, vi } from 'vitest';
import type { HandleResolutionReader } from '../../identity/HandleResolutionReader.js';
import { IdentityResolveHandleRoute } from '../routes/IdentityResolveHandleRoute.js';

const HERE = 'did:plc:aaaaaaaaaaaaaaaaaaaaaaaa';
const OUTSIDE = 'did:plc:bbbbbbbbbbbbbbbbbbbbbbbb';
const reader = {
  resolveHandle: async (handle: string) => (handle === 'alice.here.test' ? HERE : null),
} as unknown as HandleResolutionReader;

describe('com.atproto.identity.resolveHandle', () => {
  it('answers accounts here itself, and looks other handles up once in a while', async () => {
    let now = 0;
    const lookUp = vi.fn(async () => OUTSIDE);
    const route = new IdentityResolveHandleRoute(reader, lookUp, () => now);
    expect((await route.handle('alice.here.test')).body).toEqual({ did: HERE });
    expect(lookUp).not.toHaveBeenCalled();
    const both = await Promise.all([route.handle('Bob.Example.com'), route.handle('bob.example.com')]);
    expect(both.map((r) => r.body.did)).toEqual([OUTSIDE, OUTSIDE]);
    await route.handle('bob.example.com');
    expect(lookUp).toHaveBeenCalledTimes(1);
    now = 6 * 60_000;
    await route.handle('bob.example.com');
    expect(lookUp).toHaveBeenCalledTimes(2);
  });

  it('says not found for a handle nobody has, a bad answer or a failed lookup, and remembers it', async () => {
    for (const answer of [async () => null, async () => 'nonsense', async () => Promise.reject(new Error('down'))]) {
      const lookUp = vi.fn(answer);
      const route = new IdentityResolveHandleRoute(reader, lookUp);
      await expect(route.handle('gone.example.com')).rejects.toMatchObject({ error: 'HandleNotFound' });
      await expect(route.handle('gone.example.com')).rejects.toMatchObject({ error: 'HandleNotFound' });
      expect(lookUp).toHaveBeenCalledTimes(1);
    }
  });

  it('runs only so many lookups at once', async () => {
    const route = new IdentityResolveHandleRoute(reader, () => new Promise(() => {}));
    for (let i = 0; i < 50; i += 1) void route.handle(`h${i}.example.com`);
    await new Promise((resolve) => setImmediate(resolve));
    await expect(route.handle('one-more.example.com')).rejects.toMatchObject({ status: 503 });
    expect((await route.handle('alice.here.test')).body).toEqual({ did: HERE });
  });
});
