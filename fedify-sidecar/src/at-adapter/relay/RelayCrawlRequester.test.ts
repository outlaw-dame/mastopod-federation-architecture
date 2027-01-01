/**
 * requestCrawl: configuration (off switch, fixture mode, public hostnames only, relay list) and scheduling (waits for
 * the sequencer, one request per relay per round, every interval, never a retry storm). fetch is mocked throughout:
 * no test reaches a real relay.
 */
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_CRAWL_INTERVAL_MS,
  DEFAULT_MIN_ROUND_INTERVAL_MS,
  RelayCrawlRequester,
  isPublicHostname,
  resolveRelayCrawlConfig,
} from './RelayCrawlRequester.js';

function okFetch() {
  return vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response('{}', { status: 200 }));
}

describe('resolveRelayCrawlConfig', () => {
  const base = { hostname: 'pds.example.social', localFixture: false };

  it('defaults to Bluesky and the public community relays and is on for a public hostname', () => {
    expect(resolveRelayCrawlConfig({ ...base, env: {} })).toEqual({
      enabled: true,
      hostname: 'pds.example.social',
      relays: [
        'bsky.network',
        'atproto.africa',
        'relay1.eurosky.network',
        'relay.fire.hose.cam',
        'relay3.fr.hose.cam',
        'northamerica.firehose.network',
        'europe.firehose.network',
        'asia.firehose.network',
        'relay.waow.tech',
      ],
      ignoredRelays: [],
    });
  });

  it('reads ATPROTO_CRAWL_RELAYS as a comma list, accepting an https:// prefix and dropping unusable entries', () => {
    const config = resolveRelayCrawlConfig({
      ...base,
      env: { ATPROTO_CRAWL_RELAYS: ' bsky.network, https://relay.example.org/ ,http://plain.example.org, 10.0.0.1, relay.local,bsky.network' },
    });
    expect(config.relays).toEqual(['bsky.network', 'relay.example.org']);
    expect(config.ignoredRelays).toEqual(['http://plain.example.org', '10.0.0.1', 'relay.local']);
    expect(config.enabled).toBe(true);
  });

  it('is off with ATPROTO_REQUEST_CRAWL=false, in local fixture mode, and for a hostname that is not public', () => {
    expect(resolveRelayCrawlConfig({ ...base, env: { ATPROTO_REQUEST_CRAWL: 'false' } })).toMatchObject({
      enabled: false,
      disabledReason: 'ATPROTO_REQUEST_CRAWL=false',
    });
    expect(resolveRelayCrawlConfig({ ...base, localFixture: true, env: {} })).toMatchObject({ enabled: false });
    for (const hostname of ['localhost', 'sidecar', '127.0.0.1', 'pds.test', 'pds.railway.internal', 'pds.local', 'x.onion']) {
      expect(resolveRelayCrawlConfig({ ...base, hostname, env: {} }).enabled).toBe(false);
    }
    expect(resolveRelayCrawlConfig({ ...base, env: { ATPROTO_CRAWL_RELAYS: 'localhost' } })).toMatchObject({
      enabled: false,
      disabledReason: 'no usable relay in ATPROTO_CRAWL_RELAYS',
    });
  });

  it('classifies public hostnames by syntax only', () => {
    expect(isPublicHostname('staging.memorysns.social')).toBe(true);
    expect(isPublicHostname('bsky.network')).toBe(true);
    expect(isPublicHostname('::1')).toBe(false);
    expect(isPublicHostname('a..b')).toBe(false);
    expect(isPublicHostname('home.arpa')).toBe(false);
  });
});

describe('RelayCrawlRequester', () => {
  it('waits for the sequencer, then POSTs {hostname} to every relay once', async () => {
    const fetchImpl = okFetch();
    let markReady!: () => void;
    const ready = new Promise<void>((resolve) => (markReady = resolve));
    const requester = new RelayCrawlRequester({
      hostname: 'pds.example.social',
      relays: ['bsky.network', 'relay.example.org'],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      setIntervalImpl: () => ({ unref: () => undefined }),
      clearIntervalImpl: () => undefined,
    });
    requester.start(() => ready);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchImpl).not.toHaveBeenCalled();
    markReady();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe('https://bsky.network/xrpc/com.atproto.sync.requestCrawl');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' });
    expect(JSON.parse(String(init!.body))).toEqual({ hostname: 'pds.example.social' });
    expect(String(fetchImpl.mock.calls[1]![0])).toBe('https://relay.example.org/xrpc/com.atproto.sync.requestCrawl');
    requester.stop();
  });

  it('repeats every 12 hours by default and never more often than the minimum round interval', async () => {
    const fetchImpl = okFetch();
    let tick: (() => void) | null = null;
    let intervalMs = 0;
    let now = 0;
    const requester = new RelayCrawlRequester({
      hostname: 'pds.example.social',
      relays: ['bsky.network'],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => now,
      setIntervalImpl: (fn, ms) => {
        tick = fn;
        intervalMs = ms;
        return { unref: () => undefined };
      },
      clearIntervalImpl: () => {
        tick = null;
      },
    });
    requester.start(async () => undefined);
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    expect(intervalMs).toBe(DEFAULT_CRAWL_INTERVAL_MS);

    // A trigger right after a round is ignored.
    now += 60_000;
    expect(await requester.requestCrawlRound()).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    now += DEFAULT_CRAWL_INTERVAL_MS;
    tick!();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));

    requester.stop();
    expect(tick).toBeNull();
    now += DEFAULT_CRAWL_INTERVAL_MS;
    expect(await requester.requestCrawlRound()).toEqual([]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('logs a refusal or a network failure once and waits for the next round (no retry)', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response('{"error":"InvalidRequest","message":"hostname not reachable"}', { status: 400 }))
      .mockRejectedValueOnce(new TypeError('fetch failed'));
    const warn = vi.fn();
    const requester = new RelayCrawlRequester({
      hostname: 'pds.example.social',
      relays: ['bsky.network', 'relay.example.org'],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      logger: { info: vi.fn(), warn },
      setIntervalImpl: () => ({ unref: () => undefined }),
      clearIntervalImpl: () => undefined,
    });
    const outcomes = await requester.requestCrawlRound();
    expect(outcomes).toEqual([
      { relay: 'bsky.network', ok: false, status: 400, error: '{"error":"InvalidRequest","message":"hostname not reachable"}' },
      { relay: 'relay.example.org', ok: false, error: 'fetch failed' },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('asks after writes as the reference PDS does: at most one round per 20 minutes, none before the sequencer answers', async () => {
    const fetchImpl = okFetch();
    let now = 0;
    let release: () => void = () => undefined;
    const requester = new RelayCrawlRequester({
      hostname: 'pds.example.social',
      relays: ['bsky.network', 'atproto.africa'],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => now,
      setIntervalImpl: () => ({ unref: () => undefined }),
      clearIntervalImpl: () => undefined,
    });
    // Writes before the sequencer has answered ask nothing.
    requester.notifyOfUpdate();
    requester.start(() => new Promise<void>((resolve) => (release = resolve)));
    requester.notifyOfUpdate();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchImpl).not.toHaveBeenCalled();
    // The startup round: one request per relay.
    release();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    expect(fetchImpl.mock.calls.map(([url]) => String(url))).toEqual([
      'https://bsky.network/xrpc/com.atproto.sync.requestCrawl',
      'https://atproto.africa/xrpc/com.atproto.sync.requestCrawl',
    ]);
    // Writes within 20 minutes of it ask nothing yet.
    now += DEFAULT_MIN_ROUND_INTERVAL_MS - 1;
    for (let i = 0; i < 50; i += 1) requester.notifyOfUpdate();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    // The first write after that asks once; the writes right behind it do not.
    now += 1;
    requester.notifyOfUpdate();
    requester.notifyOfUpdate();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(4));
    requester.notifyOfUpdate();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    // Nothing once stopped.
    requester.stop();
    now += DEFAULT_MIN_ROUND_INTERVAL_MS;
    requester.notifyOfUpdate();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });

  it('asks once when the 20 minutes end for writes that came inside them', async () => {
    const fetchImpl = okFetch();
    let now = 1_000;
    const planned: Array<{ fn: () => void; ms: number }> = [];
    const cleared: unknown[] = [];
    const requester = new RelayCrawlRequester({
      hostname: 'pds.example.social',
      relays: ['bsky.network'],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => now,
      setIntervalImpl: () => ({ unref: () => undefined }),
      clearIntervalImpl: () => undefined,
      setTimeoutImpl: (fn, ms) => {
        const entry = { fn, ms };
        planned.push(entry);
        return entry as unknown as { unref?: () => void };
      },
      clearTimeoutImpl: (handle) => cleared.push(handle),
    });
    requester.start(() => Promise.resolve());
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    // Nineteen minutes after the round: many writes, one plan, for the minute that is left.
    now += DEFAULT_MIN_ROUND_INTERVAL_MS - 60_000;
    for (let i = 0; i < 50; i += 1) requester.notifyOfUpdate();
    expect(planned.map(({ ms }) => ms)).toEqual([60_000]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // A timer that fires a moment early plans the rest instead of losing the writes.
    now += 59_999;
    planned[0]!.fn();
    expect(planned.map(({ ms }) => ms)).toEqual([60_000, 1]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    now += 1;
    planned[1]!.fn();
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    // The next write inside the new 20 minutes is planned again, and dropped on stop.
    now += 1;
    requester.notifyOfUpdate();
    expect(planned).toHaveLength(3);
    requester.stop();
    expect(cleared).toEqual([planned[2]]);
  });

  it('never starts a round while the sequencer has not answered, even when the interval fires', async () => {
    const fetchImpl = okFetch();
    let tick: (() => void) | null = null;
    const requester = new RelayCrawlRequester({
      hostname: 'pds.example.social',
      relays: ['bsky.network'],
      fetchImpl: fetchImpl as unknown as typeof fetch,
      setIntervalImpl: (fn) => {
        tick = fn;
        return { unref: () => undefined };
      },
      clearIntervalImpl: () => undefined,
    });
    requester.start(() => new Promise<void>(() => undefined));
    tick!();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchImpl).not.toHaveBeenCalled();
    requester.stop();
  });
});
