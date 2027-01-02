/**
 * V6.5 Phase 7: com.atproto.server.describeServer
 *
 * Returns server capability information without requiring authentication.
 * Allows AT clients to discover what features this PDS supports before
 * attempting to create sessions or write records.
 *
 * This route is read-only and config-driven — no Tier 1 writes.
 *
 * Ref: https://atproto.com/lexicon/com-atproto-server#comatprotoserverdescribeserver
 */

export interface ServerDescribeServerConfig {
  /** Hostname of this PDS, e.g. pods.example */
  hostname: string;
  /** DID of the server itself. Default: `did:web:` + hostname, as the reference PDS names itself. */
  did?: string;
  /**
   * Handle domains users can register under, each with a leading dot (e.g. `.staging.memorysns.social`).
   * Default: `.` + hostname.
   */
  availableUserDomains?: string[];
  /** Whether new accounts can be created via this PDS */
  inviteCodeRequired: boolean;
  /** Whether the server accepts account creation at all */
  acceptsNewAccounts: boolean;
  /** Contact email if publicly listed */
  contactEmail?: string;
  /** Links to external resources */
  links?: {
    privacyPolicy?: string;
    termsOfService?: string;
  };
}

export interface ServerDescribeServerResponse {
  /** Hostname of the PDS */
  availableUserDomains: string[];
  /** Server invitation code policy */
  inviteCodeRequired: boolean;
  /** Whether new accounts can be created */
  phoneVerificationRequired: boolean;
  /** Server DID. The lexicon requires it: a client that checks answers refuses this server without it. */
  did: string;
  /** Contact information */
  contact?: {
    email?: string;
  };
  /** Links to policies */
  links?: {
    privacyPolicy?: string;
    termsOfService?: string;
  };
}

export class ServerDescribeServerRoute {
  constructor(private readonly config: ServerDescribeServerConfig) {}

  async handle(): Promise<{ headers: Record<string, string>; body: ServerDescribeServerResponse }> {
    const body: ServerDescribeServerResponse = {
      availableUserDomains:
        this.config.availableUserDomains && this.config.availableUserDomains.length > 0
          ? [...this.config.availableUserDomains]
          : [`.${this.config.hostname}`],
      inviteCodeRequired: this.config.inviteCodeRequired,
      // Phone verification is not used in this deployment
      phoneVerificationRequired: false,
      did: this.config.did ?? serverDidFor(this.config.hostname),
      ...(this.config.contactEmail
        ? { contact: { email: this.config.contactEmail } }
        : {}),
      ...(this.config.links ? { links: this.config.links } : {}),
    };

    return {
      headers: { 'Content-Type': 'application/json' },
      body,
    };
  }
}

/** The server's did:web for its hostname; a port, as in local dev, is percent-encoded as did:web asks. */
export function serverDidFor(hostname: string): string {
  return `did:web:${hostname.trim().toLowerCase().replace(':', '%3A')}`;
}

/** Handle domain syntax after the leading dot: hostname labels, a TLD that does not start with a digit. */
const HANDLE_DOMAIN_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/;

/**
 * AT_HANDLE_DOMAINS (comma list, each with a leading dot, e.g. `.staging.memorysns.social`); unset or empty means
 * `.` + AT_PDS_HOSTNAME. A missing leading dot is added; an entry that is not a domain fails startup.
 */
export function parseAvailableUserDomains(raw: string | undefined, pdsHostname: string): string[] {
  const entries = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  const source = entries.length > 0 ? entries : [pdsHostname.trim().toLowerCase()];
  const out: string[] = [];
  for (const entry of source) {
    const bare = entry.replace(/^\./, '');
    if (!bare || bare.length > 253 || !HANDLE_DOMAIN_RE.test(bare)) {
      throw new Error(`AT_HANDLE_DOMAINS: "${entry}" is not a domain`);
    }
    const domain = `.${bare}`;
    if (!out.includes(domain)) out.push(domain);
  }
  return out;
}

/** AT_INVITE_CODE_REQUIRED: "true" or "1" means invite codes are required; anything else (or unset) means not. */
export function parseInviteCodeRequired(raw: string | undefined): boolean {
  const value = (raw ?? '').trim().toLowerCase();
  return value === 'true' || value === '1';
}
