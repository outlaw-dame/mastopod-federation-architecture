/** The client address of a subscribeRepos upgrade, with Fastify's trustProxy meaning. */
import { describe, expect, it } from 'vitest';
import { firehoseClientIp } from '../AtXrpcFastifyBridge.js';

function req(peer: string, forwardedFor?: string | string[]) {
  return {
    headers: forwardedFor === undefined ? {} : { 'x-forwarded-for': forwardedFor },
    socket: { remoteAddress: peer },
  } as unknown as Parameters<typeof firehoseClientIp>[0];
}

describe('firehoseClientIp', () => {
  it('uses the socket peer without a trusted proxy', () => {
    expect(firehoseClientIp(req('10.0.0.5', '203.0.113.1'), false)).toBe('10.0.0.5');
    expect(firehoseClientIp(req('::ffff:10.0.0.5', '203.0.113.1'), 0)).toBe('10.0.0.5');
  });

  it('trusts every hop with true (the left-most address), as Fastify does', () => {
    expect(firehoseClientIp(req('10.0.0.5', '203.0.113.1, 10.0.0.9'), true)).toBe('203.0.113.1');
    expect(firehoseClientIp(req('10.0.0.5'), true)).toBe('10.0.0.5');
  });

  it('trusts that many hops counted from this server', () => {
    // client -> edge proxy (appends the client) -> Pod backend (appends the edge) -> sidecar
    const forwarded = '198.51.100.7, 10.1.0.2';
    expect(firehoseClientIp(req('10.2.0.3', forwarded), 1)).toBe('10.1.0.2');
    expect(firehoseClientIp(req('10.2.0.3', forwarded), 2)).toBe('198.51.100.7');
    // A forged address in front is ignored.
    expect(firehoseClientIp(req('10.2.0.3', `6.6.6.6, ${forwarded}`), 2)).toBe('198.51.100.7');
    // More hops than the chain: the left-most.
    expect(firehoseClientIp(req('10.2.0.3', forwarded), 9)).toBe('198.51.100.7');
    expect(firehoseClientIp(req('10.2.0.3', ['198.51.100.7', '10.1.0.2']), 2)).toBe('198.51.100.7');
    expect(firehoseClientIp(req('10.2.0.3', '[2001:DB8::1], 10.1.0.2'), 2)).toBe('2001:db8::1');
  });
});
