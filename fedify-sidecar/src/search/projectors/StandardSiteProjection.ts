/**
 * standard.site long-form documents in public search.
 *
 * Lexicons (published by standard.site as com.atproto.lexicon.schema records):
 *   site.standard.publication  { url (required), name (required), description?,
 *                                preferences?: { showInDiscover?: boolean } }
 *   site.standard.document     { site (required: at-uri of a publication, or an
 *                                https URL), title (required), publishedAt
 *                                (required), path?, description?, textContent?,
 *                                content? (open union), tags?, labels?, updatedAt? }
 *
 * The body is app-specific (Leaflet, Offprint, pckt, GreenGale, ...);
 * textContent is the shared plain-text field, and Leaflet leaves it empty,
 * so text is otherwise gathered from `plaintext` fields in the content tree.
 */

export const STANDARD_SITE_DOCUMENT = 'site.standard.document';
export const STANDARD_SITE_PUBLICATION = 'site.standard.publication';

/**
 * Long-form records from before standard.site. WhiteWind still writes its
 * own; Leaflet (Jan 2026) and pckt moved to standard.site and copied their
 * records there under the same rkey, so an old copy is indexed only while no
 * standard.site record stands at the same DID and rkey.
 */
export const WHITEWIND_ENTRY = 'com.whtwnd.blog.entry';
export const LEAFLET_DOCUMENT = 'pub.leaflet.document';
export const LEAFLET_PUBLICATION = 'pub.leaflet.publication';
export const PCKT_POST = 'blog.pckt.post';
export const LEGACY_LONG_FORM_DOCUMENTS: ReadonlySet<string> = new Set([WHITEWIND_ENTRY, LEAFLET_DOCUMENT, PCKT_POST]);

// Lexicon limits are larger (title 5,000, description 30,000 characters);
// search keeps what a result needs, which also bounds what one record costs.
const MAX_TEXT_CHARS = 30_000;
const MAX_TITLE_CHARS = 500;
const MAX_SUMMARY_CHARS = 3_000;
const MAX_WALK_NODES = 20_000;
const MAX_WALK_DEPTH = 16;

export interface StandardSitePublicationInfo {
  url: string;
  showInDiscover: boolean;
}

/** Publications seen on the firehose, by at-uri. */
export interface StandardSitePublicationStore {
  get(uri: string): Promise<StandardSitePublicationInfo | null>;
  set(uri: string, info: StandardSitePublicationInfo): Promise<void>;
  delete(uri: string): Promise<void>;
  /** Remember for a day that the PDS has no such publication. */
  markMissing?(uri: string): Promise<void>;
  isMarkedMissing?(uri: string): Promise<boolean>;
  /**
   * Which long-form collection last held this DID and rkey: STANDARD_SITE_DOCUMENT
   * once a standard.site record was seen there (a legacy one doesn't replace
   * it), else the legacy collection that was indexed.
   */
  longFormAt?(did: string, rkey: string): Promise<string | null>;
  noteLongForm?(did: string, rkey: string, collection: string): Promise<void>;
}

export class InMemoryStandardSitePublicationStore implements StandardSitePublicationStore {
  private readonly entries = new Map<string, StandardSitePublicationInfo>();
  constructor(private readonly maxEntries = 50_000) {}
  async get(uri: string): Promise<StandardSitePublicationInfo | null> {
    return this.entries.get(uri) ?? null;
  }
  async set(uri: string, info: StandardSitePublicationInfo): Promise<void> {
    this.entries.delete(uri);
    if (this.entries.size >= this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
    this.entries.set(uri, info);
  }
  async delete(uri: string): Promise<void> {
    this.entries.delete(uri);
    this.missing.delete(uri);
  }
  private readonly missing = new Map<string, number>();
  async markMissing(uri: string): Promise<void> {
    if (this.missing.size >= this.maxEntries) {
      const oldest = this.missing.keys().next().value;
      if (oldest !== undefined) this.missing.delete(oldest);
    }
    this.missing.set(uri, Date.now() + 86_400_000);
  }
  async isMarkedMissing(uri: string): Promise<boolean> {
    const until = this.missing.get(uri);
    return until !== undefined && until > Date.now();
  }
  private readonly longForm = new Map<string, string>();
  async longFormAt(did: string, rkey: string): Promise<string | null> {
    return this.longForm.get(`${did}/${rkey}`) ?? null;
  }
  async noteLongForm(did: string, rkey: string, collection: string): Promise<void> {
    const key = `${did}/${rkey}`;
    if (this.longForm.get(key) === STANDARD_SITE_DOCUMENT) return;
    this.longForm.delete(key);
    if (this.longForm.size >= this.maxEntries) {
      const oldest = this.longForm.keys().next().value;
      if (oldest !== undefined) this.longForm.delete(oldest);
    }
    this.longForm.set(key, collection);
  }
}

const PUBLICATION_KEY_PREFIX = 'search:standard-site:publication:';
const LONG_FORM_KEY_PREFIX = 'search:long-form:';
const RKEY = /^[a-zA-Z0-9._:~-]{1,512}$/u;
const DID_PATTERN = /^did:[a-z]+:[a-zA-Z0-9._:%-]{1,2048}$/u;

function longFormKey(did: string, rkey: string): string {
  if (!DID_PATTERN.test(did) || !RKEY.test(rkey)) throw new Error('Invalid long-form record key');
  return `${LONG_FORM_KEY_PREFIX}${did}/${rkey}`;
}
const PUBLICATION_TTL_SECONDS = 180 * 24 * 60 * 60;
/**
 * An app that writes a document twice, as standard.site and in its own older form, writes both together, so what a
 * standard.site record leaves behind only has to last until the older copy arrives. Every document leaves one.
 */
const STANDARD_SITE_NOTE_TTL_SECONDS = 14 * 24 * 60 * 60;
const MISSING = '-';

export class RedisStandardSitePublicationStore implements StandardSitePublicationStore {
  constructor(private readonly redis: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, ...args: Array<string | number>): Promise<unknown>;
    del?(key: string): Promise<unknown>;
  }) {}

  async get(uri: string): Promise<StandardSitePublicationInfo | null> {
    const raw = await this.redis.get(this.key(uri));
    if (!raw || raw === MISSING) return null;
    try {
      const parsed = JSON.parse(raw) as Partial<StandardSitePublicationInfo>;
      if (typeof parsed.url !== 'string') return null;
      return { url: parsed.url, showInDiscover: parsed.showInDiscover !== false };
    } catch {
      return null;
    }
  }

  async set(uri: string, info: StandardSitePublicationInfo): Promise<void> {
    await this.redis.set(this.key(uri), JSON.stringify(info), 'EX', PUBLICATION_TTL_SECONDS);
  }

  async delete(uri: string): Promise<void> {
    if (this.redis.del) await this.redis.del(this.key(uri));
    else await this.redis.set(this.key(uri), '', 'EX', 1);
  }

  async markMissing(uri: string): Promise<void> {
    await this.redis.set(this.key(uri), MISSING, 'EX', 86_400);
  }

  async isMarkedMissing(uri: string): Promise<boolean> {
    return (await this.redis.get(this.key(uri))) === MISSING;
  }

  async longFormAt(did: string, rkey: string): Promise<string | null> {
    return this.redis.get(longFormKey(did, rkey));
  }

  async noteLongForm(did: string, rkey: string, collection: string): Promise<void> {
    const key = longFormKey(did, rkey);
    if (collection !== STANDARD_SITE_DOCUMENT && (await this.redis.get(key)) === STANDARD_SITE_DOCUMENT) return;
    // An older form stays noted for long: its author may move it to standard.site much later.
    const ttl = collection === STANDARD_SITE_DOCUMENT ? STANDARD_SITE_NOTE_TTL_SECONDS : PUBLICATION_TTL_SECONDS;
    await this.redis.set(key, collection, 'EX', ttl);
  }

  private key(uri: string): string {
    if (!uri.startsWith('at://') || uri.length > 2048) throw new Error('Invalid publication URI');
    return PUBLICATION_KEY_PREFIX + uri;
  }
}

/** A publication record's url and discovery preference, or null if unusable. */
export function readStandardSitePublication(record: unknown): StandardSitePublicationInfo | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  const url = canonicalHttpUrl(r['url']);
  if (!url) return null;
  const preferences = r['preferences'];
  const showInDiscover = !(preferences && typeof preferences === 'object' &&
    (preferences as Record<string, unknown>)['showInDiscover'] === false);
  return { url, showInDiscover };
}

export interface StandardSiteDocumentFields {
  title: string;
  summary?: string;
  text: string;
  publishedAt: string;
  tags?: string[];
  /** at-uri of the publication, when the document names one. */
  publicationUri?: string;
  /** Base URL given directly on a "loose" document. */
  looseSiteUrl?: string;
  path?: string;
}

/** Fields worth indexing from a document record, or null if it isn't one. */
export function readStandardSiteDocument(record: unknown): StandardSiteDocumentFields | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  const site = r['site'];
  const title = clean(r['title'], MAX_TITLE_CHARS);
  const publishedAt = typeof r['publishedAt'] === 'string' && !Number.isNaN(Date.parse(r['publishedAt']))
    ? r['publishedAt']
    : null;
  if (typeof site !== 'string' || !title || !publishedAt) return null;

  const summary = clean(r['description'], MAX_SUMMARY_CHARS);
  const textContent = clean(r['textContent'], MAX_TEXT_CHARS);
  const text = textContent || collectPlaintext(r['content']);
  const tags = readTags(r['tags']);
  const path = typeof r['path'] === 'string' && r['path'].length <= 8192 ? r['path'] : undefined;

  const fields: StandardSiteDocumentFields = { title, text, publishedAt };
  if (summary) fields.summary = summary;
  if (tags.length) fields.tags = tags;
  if (path !== undefined) fields.path = path;
  if (site.length <= 512 && /^at:\/\/did:[a-z]+:[a-zA-Z0-9._:%-]+\/site\.standard\.publication\/[a-zA-Z0-9._:~-]{1,512}$/u.test(site)) {
    fields.publicationUri = site;
  } else {
    const loose = canonicalHttpUrl(site);
    if (loose) fields.looseSiteUrl = loose;
  }
  return fields;
}

function readTags(value: unknown): string[] {
  return Array.isArray(value)
    ? Array.from(new Set(value
        .filter((t): t is string => typeof t === 'string')
        .map((t) => t.replace(/^#+/u, '').trim().toLowerCase())
        .filter((t) => t.length > 0 && t.length <= 128))).slice(0, 50)
    : [];
}

const HOST = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/u;

/** A legacy Leaflet publication: its address is https:// and its base_path host. */
export function readLeafletPublication(record: unknown): StandardSitePublicationInfo | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  const basePath = typeof r['base_path'] === 'string' ? r['base_path'].trim().toLowerCase().replace(/\/+$/u, '') : '';
  if (!HOST.test(basePath)) return null;
  const url = canonicalHttpUrl(`https://${basePath}`);
  if (!url) return null;
  const preferences = r['preferences'];
  const showInDiscover = !(preferences && typeof preferences === 'object' &&
    (preferences as Record<string, unknown>)['showInDiscover'] === false);
  return { url, showInDiscover };
}

export interface LegacyLongFormFields {
  title: string;
  summary?: string;
  text: string;
  publishedAt: string;
  tags?: string[];
  /** The author's legacy publication, when the record names one. */
  publicationUri?: string;
  /** Address known from the record alone. */
  url?: string;
}

export type LegacyLongForm =
  | { kind: 'document'; fields: LegacyLongFormFields }
  /** A draft or an entry not shared publicly: kept out, and removed if indexed. */
  | { kind: 'hidden' };

/**
 * Fields worth indexing from a WhiteWind entry, a pre-standard.site Leaflet
 * document or a pckt post, or null when the record isn't one.
 */
export function readLegacyLongForm(
  collection: string, record: unknown, did: string, rkey: string, fallbackDate: string,
): LegacyLongForm | null {
  if (!record || typeof record !== 'object' || !DID_PATTERN.test(did) || !RKEY.test(rkey)) return null;
  const r = record as Record<string, unknown>;
  const date = (value: unknown): string | null =>
    typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : null;

  if (collection === WHITEWIND_ENTRY) {
    // visibility is a closed enum: public, url (unlisted), author (private).
    if ((r['visibility'] !== undefined && r['visibility'] !== 'public') || r['isDraft'] === true) {
      return { kind: 'hidden' };
    }
    const text = clean(r['content'], MAX_TEXT_CHARS);
    if (!text) return null;
    // The title is optional: fall back to the first line of the Markdown.
    const firstLine = text.split('\n').map((line) => line.replace(/^#+\s*/u, '').trim()).find(Boolean) ?? '';
    const title = clean(r['title'], MAX_TITLE_CHARS) || firstLine.slice(0, 120);
    if (!title) return null;
    const summary = clean(r['subtitle'], MAX_SUMMARY_CHARS);
    return {
      kind: 'document',
      fields: {
        title, text, publishedAt: date(r['createdAt']) ?? fallbackDate,
        ...(summary ? { summary } : {}),
        url: `https://whtwnd.com/${did}/${rkey}`,
      },
    };
  }

  if (collection === LEAFLET_DOCUMENT) {
    const title = clean(r['title'], MAX_TITLE_CHARS);
    if (!title) return null;
    // Leaflet treats a document without a publish date as a draft: kept out,
    // and removed if it was indexed before it went back to being one.
    const publishedAt = date(r['publishedAt']);
    if (!publishedAt) return { kind: 'hidden' };
    const summary = clean(r['description'], MAX_SUMMARY_CHARS);
    const tags = readTags(r['tags']);
    const publication = typeof r['publication'] === 'string' && r['publication'].length <= 2600 &&
      /^at:\/\/did:[a-z]+:[a-zA-Z0-9._:%-]+\/pub\.leaflet\.publication\/[a-zA-Z0-9._:~-]{1,512}$/u.test(r['publication'])
      ? r['publication']
      : undefined;
    return {
      kind: 'document',
      fields: {
        title, text: collectPlaintext(r['pages']), publishedAt,
        ...(summary ? { summary } : {}),
        ...(tags.length ? { tags } : {}),
        ...(publication
          ? { publicationUri: publication }
          // A document outside any publication lives under the author's page.
          : { url: `https://leaflet.pub/p/${did}/${rkey}` }),
      },
    };
  }

  if (collection === PCKT_POST) {
    const title = clean(r['title'], MAX_TITLE_CHARS);
    if (!title) return null;
    const text = clean(r['bodyPlain'], MAX_TEXT_CHARS) || collectPlaintext(r['blocks']);
    const tags = readTags(r['tags']);
    // pckt stored the address in the post; only its own domain is believed.
    const url = canonicalHttpUrl(r['url']);
    const host = url ? new URL(url).hostname : '';
    const ownUrl = url && (host === 'pckt.blog' || host.endsWith('.pckt.blog')) ? url : undefined;
    return {
      kind: 'document',
      fields: {
        title, text, publishedAt: date(r['publishedAt']) ?? date(r['updatedAt']) ?? fallbackDate,
        ...(tags.length ? { tags } : {}),
        ...(ownUrl ? { url: ownUrl } : {}),
      },
    };
  }
  return null;
}

/**
 * The document's web address: the publication (or loose site) URL joined
 * with the document path as strings, as Bluesky's AppView does, so a
 * publication on a sub-path keeps it.
 */
export function standardSiteDocumentUrl(baseUrl: string, path: string | undefined): string | null {
  const base = baseUrl.replace(/\/+$/u, '');
  if (path === undefined || path === '' || path === '/') return canonicalHttpUrl(base);
  if (/[\u0000-\u0020\u007f\\]/u.test(path) || path.includes('://')) return null;
  // No climbing out of the publication's own path.
  if (path.split('/').some((segment) => segment === '..' || segment === '.')) return null;
  const joined = canonicalHttpUrl(`${base}/${path.replace(/^\/+/u, '')}`);
  const root = canonicalHttpUrl(base);
  if (!joined || !root) return null;
  // Percent-encoded dot segments are resolved by URL parsing too: the result
  // must still sit under the publication's own address.
  const rootPath = new URL(root).pathname.replace(/\/+$/u, '');
  const joinedUrl = new URL(joined);
  if (joinedUrl.origin !== new URL(root).origin) return null;
  if (rootPath && joinedUrl.pathname !== rootPath && !joinedUrl.pathname.startsWith(`${rootPath}/`)) return null;
  return joined;
}

function canonicalHttpUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 4096) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  url.hash = '';
  url.search = '';
  let out = url.toString();
  if (out.endsWith('/') && url.pathname !== '/') out = out.slice(0, -1);
  return out;
}

function clean(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\u0000/gu, '').trim().slice(0, max);
}

/**
 * Plain text from an app-specific content tree: every `plaintext` string
 * (Leaflet text and header blocks), in document order, bounded.
 */
function collectPlaintext(content: unknown): string {
  const parts: string[] = [];
  let length = 0;
  let nodes = 0;
  const walk = (node: unknown, depth: number): void => {
    if (length >= MAX_TEXT_CHARS || nodes >= MAX_WALK_NODES || depth > MAX_WALK_DEPTH) return;
    nodes += 1;
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1);
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      if (key === 'plaintext' && typeof value === 'string') {
        const text = value.trim();
        if (text) {
          parts.push(text);
          length += text.length + 1;
        }
      } else if (value && typeof value === 'object') {
        walk(value, depth + 1);
      }
    }
  };
  walk(content, 0);
  return parts.join('\n').slice(0, MAX_TEXT_CHARS);
}

/**
 * Looks up a publication we never saw on the firehose (created before we
 * listened, or expired from the store) at the author's own PDS.
 *   info      the publication
 *   'missing' the PDS says there is no such record
 *   null      couldn't tell now (network, timeout, unexpected answer)
 */
export interface StandardSitePublicationFetcher {
  fetch(uri: string): Promise<StandardSitePublicationInfo | 'missing' | null>;
}

export interface HttpStandardSitePublicationFetcherOptions {
  /** The account's PDS base URL from its DID document, or null. */
  resolvePds(did: string): Promise<string | null>;
  /** GET through the public-address-only client (utils/safeHttp safeGet). */
  get(url: string, options: { timeoutMs: number; maxBytes: number; headers: Record<string, string> }):
    Promise<{ statusCode: number; body: Buffer; truncated: boolean } | null>;
  timeoutMs?: number;
}

const PUBLICATION_URI = /^at:\/\/(did:[a-z]+:[a-zA-Z0-9._:%-]+)\/(site\.standard\.publication|pub\.leaflet\.publication)\/([a-zA-Z0-9._:~-]{1,512})$/u;

export class HttpStandardSitePublicationFetcher implements StandardSitePublicationFetcher {
  /** One lookup per publication at a time: a burst of its documents shares it. */
  private readonly inFlight = new Map<string, Promise<StandardSitePublicationInfo | 'missing' | null>>();

  constructor(private readonly options: HttpStandardSitePublicationFetcherOptions) {}

  fetch(uri: string): Promise<StandardSitePublicationInfo | 'missing' | null> {
    const pending = this.inFlight.get(uri);
    if (pending) return pending;
    const lookup = this.lookup(uri).finally(() => this.inFlight.delete(uri));
    this.inFlight.set(uri, lookup);
    return lookup;
  }

  private async lookup(uri: string): Promise<StandardSitePublicationInfo | 'missing' | null> {
    const match = PUBLICATION_URI.exec(uri);
    if (!match) return 'missing';
    const [, did, collection, rkey] = match as unknown as [string, string, string, string];
    let pds: string | null;
    try {
      pds = await this.options.resolvePds(did);
    } catch {
      return null;
    }
    if (!pds) return null;
    const url = new URL('/xrpc/com.atproto.repo.getRecord', pds);
    url.searchParams.set('repo', did);
    url.searchParams.set('collection', collection);
    url.searchParams.set('rkey', rkey);
    const response = await this.options.get(url.toString(), {
      timeoutMs: this.options.timeoutMs ?? 5_000,
      maxBytes: 256 * 1024,
      headers: { accept: 'application/json' },
    }).catch(() => null);
    if (!response || response.truncated) return null;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(response.body.toString('utf8')) as Record<string, unknown>;
    } catch {
      return null;
    }
    if (response.statusCode === 400 && body['error'] === 'RecordNotFound') return 'missing';
    if (response.statusCode === 404) return 'missing';
    if (response.statusCode !== 200) return null;
    // The PDS must answer for the record we asked about.
    if (body['uri'] !== uri) return null;
    const read = collection === LEAFLET_PUBLICATION ? readLeafletPublication : readStandardSitePublication;
    return read(body['value']) ?? 'missing';
  }
}
