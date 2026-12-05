import dns from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import net from 'node:net';
import { Agent } from 'undici';

/**
 * SSRF guard for remote media fetches.
 *
 * Two layers:
 *  1. assertSafeRemoteUrl() rejects bad schemes, userinfo, internal names and
 *     addresses up front (cheap, gives clear errors).
 *  2. remoteFetchDispatcher checks every address again at connect time, inside
 *     the socket's own DNS lookup. The address that is checked is the address
 *     that is dialled, so a name that resolves to a public address for the
 *     first check and to an internal one for the connection (DNS rebinding)
 *     is refused.
 */

const BLOCKED_HOSTNAMES = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata'
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  '.internal',
  '.local',
  '.localhost',
  '.localdomain',
  '.home.arpa',
  '.intranet',
  '.corp',
  '.lan'
];

// Separate lists: a BlockList also matches IPv4 addresses against its IPv6
// rules (as ::ffff:a.b.c.d), so one list would refuse every IPv4 address.
const BLOCKED_V4 = new net.BlockList();
const BLOCKED_V6 = new net.BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16],
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4] // reserved, broadcast
] as const) BLOCKED_V4.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of [
  ['::', 96], // unspecified, loopback, IPv4-compatible
  ['::ffff:0:0', 96], // IPv4-mapped
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['2001::', 23], // IETF protocol assignments, incl. Teredo
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8] // multicast
] as const) BLOCKED_V6.addSubnet(network, prefix, 'ipv6');

/** True only for a public unicast address. */
export function isPublicAddress(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return !BLOCKED_V4.check(ip, 'ipv4');
  // IPv4-mapped and IPv4-compatible forms fall in ::ffff:0:0/96 and ::/96 and
  // are refused whatever they map to.
  if (family === 6) return !BLOCKED_V6.check(ip, 'ipv6');
  return false;
}

/**
 * End-to-end tests only. With NODE_ENV=test and MEDIA_SSRF_TEST_LOOPBACK=true
 * (both are needed), names under the reserved `.test` TLD (RFC 6761, never
 * resolvable on the internet) resolve to 127.0.0.1, so a local fixture server
 * can stand in for a remote host. Any other environment ignores the switch.
 */
export function isTestLoopbackHost(host: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'test' && env.MEDIA_SSRF_TEST_LOOPBACK === 'true' && /^[a-z0-9-]+(\.[a-z0-9-]+)*\.test$/.test(host);
}

function assertPublicIp(ip: string): void {
  if (!isPublicAddress(ip)) throw new Error(`Blocked non-public address: ${ip}`);
}

function stripBrackets(hostname: string): string {
  return hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
}

function assertAllowedHostname(hostname: string): void {
  const host = hostname.replace(/\.$/, '');
  if (!host) throw new Error('Remote host is required');
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw new Error(`Blocked internal hostname: ${host}`);
  }
  // A bare single-label name resolves through search domains to internal hosts.
  if (!net.isIP(host) && !host.includes('.')) throw new Error(`Blocked single-label hostname: ${host}`);
}

export async function assertSafeRemoteUrl(rawUrl: string): Promise<URL> {
  const url = new URL(rawUrl);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('Only http(s) URLs are permitted');
  }
  if (url.username || url.password) {
    throw new Error('Userinfo is not permitted in media URLs');
  }
  const hostname = stripBrackets(url.hostname.trim().toLowerCase());
  assertAllowedHostname(hostname);
  if (isTestLoopbackHost(hostname)) return url;

  if (net.isIP(hostname)) {
    assertPublicIp(hostname);
    return url;
  }

  const answers = await dns.lookup(hostname, { all: true, verbatim: true });
  if (answers.length === 0) {
    throw new Error('Unable to resolve remote host');
  }
  for (const answer of answers) {
    assertPublicIp(answer.address);
  }

  return url;
}

type Resolver = (hostname: string) => Promise<LookupAddress[]>;
type LookupCallback = (error: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void;

/**
 * A socket `lookup` that resolves, refuses any non-public answer and hands
 * the checked address to the socket. Every answer must be public: a name
 * that mixes public and internal answers is refused outright.
 */
export function createSafeLookup(resolve: Resolver = (hostname) => dns.lookup(hostname, { all: true, verbatim: true })) {
  return (hostname: string, options: { all?: boolean } | number | undefined, callback: LookupCallback): void => {
    const all = typeof options === 'object' && options !== null && options.all === true;
    let host: string;
    try {
      host = stripBrackets(String(hostname).toLowerCase());
      assertAllowedHostname(host);
    } catch (error) {
      callback(Object.assign(error as Error, { code: 'ESSRFBLOCKED' }), all ? [] : '', 0);
      return;
    }
    if (isTestLoopbackHost(host)) {
      if (all) callback(null, [{ address: '127.0.0.1', family: 4 }]);
      else callback(null, '127.0.0.1', 4);
      return;
    }
    const literal = net.isIP(host);
    const answers: Promise<LookupAddress[]> = literal
      ? Promise.resolve([{ address: host, family: literal }])
      : resolve(host);
    answers.then(
      (list) => {
        if (list.length === 0) throw Object.assign(new Error('Unable to resolve remote host'), { code: 'ENOTFOUND' });
        for (const answer of list) {
          if (!isPublicAddress(answer.address)) {
            throw Object.assign(new Error(`Blocked non-public address: ${answer.address}`), { code: 'ESSRFBLOCKED' });
          }
        }
        if (all) callback(null, list);
        else callback(null, list[0].address, list[0].family);
      },
      (error) => callback(error, all ? [] : '', 0)
    ).catch((error) => callback(error, all ? [] : '', 0));
  };
}

export interface RemoteDispatcherOptions {
  resolve?: Resolver;
  connectTimeoutMs?: number;
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
  maxResponseBytes?: number;
}

/** An undici dispatcher for remote media: connect-time address checks, bounded timeouts and size. */
export function createRemoteFetchDispatcher(options: RemoteDispatcherOptions = {}): Agent {
  return new Agent({
    connect: {
      lookup: createSafeLookup(options.resolve) as never,
      timeout: options.connectTimeoutMs ?? 10_000
    },
    headersTimeout: options.headersTimeoutMs ?? 15_000,
    bodyTimeout: options.bodyTimeoutMs ?? 30_000,
    maxResponseSize: options.maxResponseBytes ?? -1,
    connections: 16,
    pipelining: 0
  });
}
