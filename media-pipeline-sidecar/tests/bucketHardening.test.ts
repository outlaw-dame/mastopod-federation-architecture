/**
 * Hash-keyed bucket behind the CDN: conditional writes, optional IPFS links,
 * cache headers, private-bucket routing and delivery configuration warnings.
 *
 * Uses the real S3 client against a small in-process S3 stand-in
 * (path-style requests), so headers are checked as the provider sees them.
 */
import { after, before, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { createHash } from 'node:crypto';

interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string | string[] | undefined>;
  query?: string;
}

const objects = new Map<string, { body: Buffer; headers: Record<string, string> }>();
const requests: RecordedRequest[] = [];
const uploads = new Map<string, Map<number, Buffer>>();
const aborted: string[] = [];
let mode: { conditional: 'honour' | 'unsupported'; tagging?: 'reject'; failParts?: boolean } = { conditional: 'honour' };
let server: Server | undefined;
let endpoint = '';
let configModule: typeof import('../src/config/config.ts');
let client: typeof import('../src/storage/filebaseClient.ts');
let policy: typeof import('../src/storage/objectStorePolicy.ts');

function decodeChunked(raw: Buffer, headers: RecordedRequest['headers']): Buffer {
  const encoding = String(headers['content-encoding'] || '');
  const sha = String(headers['x-amz-content-sha256'] || '');
  if (!encoding.includes('aws-chunked') && !sha.startsWith('STREAMING-')) return raw;
  const parts: Buffer[] = [];
  let offset = 0;
  while (offset < raw.length) {
    const lineEnd = raw.indexOf('\r\n', offset);
    if (lineEnd < 0) break;
    const size = Number.parseInt(raw.subarray(offset, lineEnd).toString().split(';')[0], 16);
    if (!size) break;
    parts.push(raw.subarray(lineEnd + 2, lineEnd + 2 + size));
    offset = lineEnd + 2 + size + 2;
  }
  return Buffer.concat(parts);
}

before(async () => {
  server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const url = new URL(req.url || '/', 'http://s3.local');
    const path = url.pathname;
    requests.push({ method: req.method || '', path, headers: req.headers, query: url.search });

    // Multipart uploads, as R2 answers them.
    const uploadId = url.searchParams.get('uploadId');
    if (req.method === 'POST' && url.searchParams.has('uploads')) {
      const id = `upload-${uploads.size + 1}`;
      uploads.set(id, new Map());
      res.setHeader('content-type', 'application/xml');
      res.end(`<InitiateMultipartUploadResult><Bucket>media</Bucket><Key>${path}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`);
      return;
    }
    if (req.method === 'PUT' && uploadId) {
      if (mode.failParts) {
        res.statusCode = 403;
        res.setHeader('content-type', 'application/xml');
        res.end('<Error><Code>SignatureDoesNotMatch</Code></Error>');
        return;
      }
      const part = Number(url.searchParams.get('partNumber'));
      uploads.get(uploadId)?.set(part, decodeChunked(Buffer.concat(chunks), req.headers));
      res.setHeader('etag', `"etag-${part}"`);
      res.end();
      return;
    }
    if (req.method === 'POST' && uploadId) {
      const parts = uploads.get(uploadId)!;
      const ordered = [...parts.keys()].sort((a, b) => a - b).map((n) => parts.get(n)!);
      objects.set(path, { body: Buffer.concat(ordered), headers: {} });
      uploads.delete(uploadId);
      res.setHeader('content-type', 'application/xml');
      res.end(`<CompleteMultipartUploadResult><Bucket>media</Bucket><Key>${path}</Key><ETag>"done"</ETag></CompleteMultipartUploadResult>`);
      return;
    }
    if (req.method === 'DELETE' && uploadId) {
      uploads.delete(uploadId);
      aborted.push(uploadId);
      res.statusCode = 204;
      res.end();
      return;
    }

    if (req.method === 'PUT') {
      if (mode.tagging === 'reject' && req.headers['x-amz-tagging'] !== undefined) {
        // What Cloudflare R2 answers to a header it does not implement.
        res.statusCode = 501;
        res.setHeader('content-type', 'application/xml');
        res.end('<Error><Code>NotImplemented</Code><Message>Header x-amz-tagging not implemented</Message></Error>');
        return;
      }
      if (req.headers['if-none-match'] === '*' && mode.conditional === 'unsupported') {
        res.statusCode = 501;
        res.setHeader('content-type', 'application/xml');
        res.end('<Error><Code>NotImplemented</Code></Error>');
        return;
      }
      if (req.headers['if-none-match'] === '*' && objects.has(path)) {
        res.statusCode = 412;
        res.setHeader('content-type', 'application/xml');
        res.end('<Error><Code>PreconditionFailed</Code></Error>');
        return;
      }
      objects.set(path, {
        body: decodeChunked(Buffer.concat(chunks), req.headers),
        headers: {
          'cache-control': String(req.headers['cache-control'] || ''),
          'content-type': String(req.headers['content-type'] || '')
        }
      });
      res.statusCode = 200;
      res.end();
      return;
    }

    if (req.method === 'HEAD') {
      const stored = objects.get(path);
      if (!stored) {
        res.statusCode = 404;
        res.end();
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-length', String(stored.body.length));
      res.setHeader('x-amz-meta-cid', 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi');
      res.end();
      return;
    }

    res.statusCode = 405;
    res.end();
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no address');
  endpoint = `http://127.0.0.1:${address.port}`;

  configModule = await import('../src/config/config.ts');
  client = await import('../src/storage/filebaseClient.ts');
  policy = await import('../src/storage/objectStorePolicy.ts');
});

after(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
});

function configure(overrides: Record<string, string | undefined>): void {
  const base: Record<string, string | undefined> = {
    MEDIA_OBJECT_STORE_BACKEND: 's3',
    S3_ENDPOINT: endpoint,
    S3_BUCKET: 'media',
    S3_ACCESS_KEY_ID: 'test',
    S3_SECRET_ACCESS_KEY: 'test',
    S3_FORCE_PATH_STYLE: 'true',
    S3_CONDITIONAL_WRITES: undefined,
    S3_OBJECT_TAGGING: undefined,
    MEDIA_PRIVATE_S3_OBJECT_TAGGING: undefined,
    MEDIA_IPFS_LINKS_ENABLED: undefined,
    MEDIA_SKIP_EXISTING_OBJECTS: undefined,
    MEDIA_PRIVATE_STORE: undefined,
    MEDIA_PRIVATE_S3_BUCKET: undefined,
    MEDIA_PRIVATE_S3_ENDPOINT: undefined,
    MEDIA_URL_SIGNING_SECRET: 'test-signing-secret-0123456789abcdef',
    CLOUDFLARE_MEDIA_DOMAIN: undefined,
    IPFS_GATEWAY_BASE: undefined
  };
  for (const [key, value] of Object.entries({ ...base, ...overrides })) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  configModule.reloadConfigFromEnv();
}

beforeEach(() => {
  objects.clear();
  requests.length = 0;
  uploads.clear();
  aborted.length = 0;
  mode = { conditional: 'honour' };
});

describe('conditional writes', () => {
  test('content-addressed writes use If-None-Match and treat 412 as already stored', async () => {
    configure({ S3_CONDITIONAL_WRITES: 'true', MEDIA_SKIP_EXISTING_OBJECTS: 'false' });
    const body = Buffer.from('image bytes');
    await client.uploadToFilebase({ key: 'abc.webp', body, contentType: 'image/webp', objectClass: 'canonical-original' });
    await client.uploadToFilebase({ key: 'abc.webp', body, contentType: 'image/webp', objectClass: 'canonical-original' });

    const puts = requests.filter((r) => r.method === 'PUT');
    assert.equal(puts.length, 2);
    assert.ok(puts.every((r) => r.headers['if-none-match'] === '*'));
    assert.deepEqual(objects.get('/media/abc.webp')?.body, body);
  });

  test('a provider without conditional writes gets one unconditional retry', async () => {
    configure({ S3_CONDITIONAL_WRITES: 'true', MEDIA_SKIP_EXISTING_OBJECTS: 'false' });
    mode = { conditional: 'unsupported' };
    await client.uploadToFilebase({ key: 'def.webp', body: Buffer.from('x'), contentType: 'image/webp' });
    const puts = requests.filter((r) => r.method === 'PUT');
    assert.equal(puts.length, 2);
    assert.equal(puts[0].headers['if-none-match'], '*');
    assert.equal(puts[1].headers['if-none-match'], undefined);
    assert.ok(objects.has('/media/def.webp'));
  });

  test('transient hand-off objects are never conditional, and auto stays off for unknown providers', async () => {
    configure({ S3_CONDITIONAL_WRITES: 'true' });
    await client.uploadTransientToFilebase({ body: Buffer.from('raw'), contentType: 'image/png', traceId: 't1' });
    assert.equal(requests.find((r) => r.method === 'PUT')?.headers['if-none-match'], undefined);

    configure({});
    assert.equal(configModule.config.s3ConditionalWrites, false);
    configure({ S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com' });
    assert.equal(configModule.config.s3ConditionalWrites, true);
    configure({ S3_ENDPOINT: 'https://s3.us-east-1.amazonaws.com' });
    assert.equal(configModule.config.s3ConditionalWrites, true);
  });
});

describe('object tags on Cloudflare R2', () => {
  test('auto leaves tags off for R2 endpoints and on elsewhere, and can be overridden', () => {
    configure({ S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com' });
    assert.equal(configModule.config.s3ObjectTagging, false);
    assert.equal(configModule.config.privateS3.objectTagging, false);
    configure({ S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com', MEDIA_PRIVATE_S3_ENDPOINT: 'https://s3.us-east-1.amazonaws.com' });
    assert.equal(configModule.config.s3ObjectTagging, false);
    assert.equal(configModule.config.privateS3.objectTagging, true);
    configure({ S3_ENDPOINT: 'https://s3.us-east-1.amazonaws.com' });
    assert.equal(configModule.config.s3ObjectTagging, true);
    configure({ S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com', S3_OBJECT_TAGGING: 'true' });
    assert.equal(configModule.config.s3ObjectTagging, true);
  });

  test('a store that refuses tags still receives every upload when tagging is off', async () => {
    configure({ S3_OBJECT_TAGGING: 'false', S3_CONDITIONAL_WRITES: 'true', MEDIA_SKIP_EXISTING_OBJECTS: 'false' });
    mode = { conditional: 'honour', tagging: 'reject' };
    await client.uploadToFilebase({ key: 'avatar.webp', body: Buffer.from('pic'), contentType: 'image/webp', objectClass: 'canonical-original' });
    await client.uploadTransientToFilebase({ body: Buffer.from('raw'), contentType: 'image/png', traceId: 't2' });

    const puts = requests.filter((r) => r.method === 'PUT');
    assert.equal(puts.length, 2);
    assert.ok(puts.every((r) => r.headers['x-amz-tagging'] === undefined));
    assert.ok(objects.has('/media/avatar.webp'));
  });

  test('tags are still sent where supported, and a refusal names the operation and status', async () => {
    configure({ S3_OBJECT_TAGGING: 'true', S3_CONDITIONAL_WRITES: 'false', MEDIA_SKIP_EXISTING_OBJECTS: 'false' });
    await client.uploadToFilebase({ key: 'tagged.webp', body: Buffer.from('t'), contentType: 'image/webp' });
    assert.match(String(requests.find((r) => r.method === 'PUT')?.headers['x-amz-tagging']), /media-class=canonical/);

    mode = { conditional: 'honour', tagging: 'reject' };
    await assert.rejects(
      client.uploadToFilebase({ key: 'refused.webp', body: Buffer.from('r'), contentType: 'image/webp' }),
      /PutObject refused\.webp: NotImplemented 501/
    );
  });
});

describe('file uploads on Cloudflare R2', () => {
  test('a file is sent with its length and no streamed trailing checksum, which R2 refuses', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    configure({ S3_CONDITIONAL_WRITES: 'false', MEDIA_SKIP_EXISTING_OBJECTS: 'false' });
    const dir = await mkdtemp(path.join(tmpdir(), 'r2-upload-'));
    try {
      const filePath = path.join(dir, 'source.bin');
      const bytes = Buffer.from('avatar bytes from a file');
      await writeFile(filePath, bytes);
      const { key } = await client.uploadTransientToFilebase({ filePath, contentType: 'image/png', traceId: 't3' });
      await client.uploadFileToFilebase({ key: 'file-original.png', filePath, contentType: 'image/png' });

      const puts = requests.filter((r) => r.method === 'PUT');
      assert.equal(puts.length, 2);
      for (const put of puts) {
        assert.equal(put.headers['content-length'], String(bytes.byteLength));
        assert.ok(!String(put.headers['content-encoding'] || '').includes('aws-chunked'));
        assert.ok(!String(put.headers['x-amz-content-sha256'] || '').startsWith('STREAMING-'));
        // R2 refuses a file stream; the file goes from memory, signed with its own hash.
        assert.equal(put.headers['x-amz-content-sha256'], createHash('sha256').update(bytes).digest('hex'));
        assert.match(String(put.headers['authorization']), /SignedHeaders=[^,]*x-amz-content-sha256/);
        assert.equal(put.headers['x-amz-trailer'], undefined);
        assert.equal(put.headers['transfer-encoding'], undefined);
      }
      assert.deepEqual(objects.get(`/media/${key}`)?.body, bytes);
      assert.deepEqual(objects.get('/media/file-original.png')?.body, bytes);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a file larger than one part goes as a multipart upload of in-memory parts', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    configure({ S3_CONDITIONAL_WRITES: 'false', MEDIA_SKIP_EXISTING_OBJECTS: 'false', MEDIA_UPLOAD_PART_BYTES: String(5 * 1024 * 1024) });
    const dir = await mkdtemp(path.join(tmpdir(), 'r2-multipart-'));
    try {
      const filePath = path.join(dir, 'video.mp4');
      // Two full parts and a short last one, each part different so order shows.
      const bytes = Buffer.concat([Buffer.alloc(5 * 1024 * 1024, 1), Buffer.alloc(5 * 1024 * 1024, 2), Buffer.alloc(1234, 3)]);
      await writeFile(filePath, bytes);
      await client.uploadFileToFilebase({ key: 'large.mp4', filePath, contentType: 'video/mp4' });

      assert.deepEqual(objects.get('/media/large.mp4')?.body, bytes);
      const parts = requests.filter((r) => r.method === 'PUT');
      assert.equal(parts.length, 3);
      for (const part of parts) {
        assert.match(String(part.query), /partNumber=\d&uploadId=upload-/);
        assert.ok(!String(part.headers['x-amz-content-sha256'] || '').startsWith('STREAMING-'));
        assert.match(String(part.headers['x-amz-content-sha256']), /^[0-9a-f]{64}$/, 'each part is signed with its own hash');
        assert.equal(part.headers['transfer-encoding'], undefined);
      }
      const created = requests.find((r) => r.method === 'POST' && String(r.query).includes('uploads'));
      assert.equal(created?.headers['content-type'], 'video/mp4');
      assert.equal(created?.headers['cache-control'] !== undefined, true, 'the object policy goes on the upload');

      // A file of exactly one part goes whole.
      requests.length = 0;
      const onePart = path.join(dir, 'one.png');
      await writeFile(onePart, Buffer.alloc(5 * 1024 * 1024, 4));
      await client.uploadFileToFilebase({ key: 'one.png', filePath: onePart, contentType: 'image/png' });
      assert.deepEqual(requests.map((r) => r.method), ['PUT']);
      assert.ok(!String(requests[0].query).includes('uploadId'), 'not a multipart upload');
    } finally {
      configure({});
      await rm(dir, { recursive: true, force: true });
    }
  });

  test('a failed part aborts the multipart upload, so no parts are left behind', async () => {
    const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const path = await import('node:path');
    configure({ S3_CONDITIONAL_WRITES: 'false', MEDIA_SKIP_EXISTING_OBJECTS: 'false', MEDIA_UPLOAD_PART_BYTES: String(5 * 1024 * 1024) });
    const dir = await mkdtemp(path.join(tmpdir(), 'r2-abort-'));
    mode = { conditional: 'honour', failParts: true };
    try {
      const filePath = path.join(dir, 'video.mp4');
      await writeFile(filePath, Buffer.alloc(6 * 1024 * 1024, 5));
      await assert.rejects(client.uploadFileToFilebase({ key: 'broken.mp4', filePath, contentType: 'video/mp4' }), /MultipartUpload broken\.mp4/);
      assert.equal(aborted.length, 1);
      assert.equal(objects.has('/media/broken.mp4'), false);
    } finally {
      configure({});
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('refused uploads', () => {
  test('log how the request was signed and framed, without the credential', async () => {
    const { logger } = await import('../src/logger.ts');
    const seen: Array<{ fields: Record<string, unknown>; message: string }> = [];
    const original = logger.warn.bind(logger);
    (logger as unknown as { warn: (f: Record<string, unknown>, m: string) => void }).warn = (fields, message) => {
      seen.push({ fields, message });
    };
    try {
      configure({ S3_OBJECT_TAGGING: 'true', S3_CONDITIONAL_WRITES: 'false', MEDIA_SKIP_EXISTING_OBJECTS: 'false' });
      mode = { conditional: 'honour', tagging: 'reject' };
      await assert.rejects(client.uploadToFilebase({ key: 'diag.webp', body: Buffer.from('d'), contentType: 'image/webp' }));
    } finally {
      (logger as unknown as { warn: typeof original }).warn = original;
    }
    const entry = seen.find((e) => e.message === 'object-store-put-refused');
    assert.ok(entry);
    assert.equal(entry.fields.status, 501);
    assert.equal(entry.fields.store, 'public');
    assert.ok((entry.fields.signedHeaders as string[]).includes('host'));
    assert.equal((entry.fields.shape as Record<string, string>)['content-length'], '1');
    assert.ok(!JSON.stringify(entry.fields).includes('Signature='));
    assert.ok(!JSON.stringify(entry.fields).includes('Credential='));
  });
});

describe('dedupe', () => {
  test('an existing object of the same size is not uploaded again', async () => {
    configure({});
    const body = Buffer.from('same bytes');
    await client.uploadToFilebase({ key: 'dup.webp', body, contentType: 'image/webp' });
    await client.uploadToFilebase({ key: 'dup.webp', body, contentType: 'image/webp' });
    assert.equal(requests.filter((r) => r.method === 'PUT').length, 1);
  });
});

describe('IPFS links are optional', () => {
  test('auto turns CID lookups on only for Filebase', () => {
    configure({});
    assert.equal(configModule.config.mediaIpfsLinksEnabled, false);
    configure({ S3_ENDPOINT: 'https://s3.filebase.com' });
    assert.equal(configModule.config.mediaIpfsLinksEnabled, true);
    configure({ S3_ENDPOINT: 'https://s3.filebase.com', MEDIA_IPFS_LINKS_ENABLED: 'false' });
    assert.equal(configModule.config.mediaIpfsLinksEnabled, false);
  });

  test('a CID is read only when enabled and never for private objects', async () => {
    configure({ MEDIA_IPFS_LINKS_ENABLED: 'true' });
    const withCid = await client.uploadToFilebase({ key: 'cid1.webp', body: Buffer.from('a'), contentType: 'image/webp', resolveCid: true });
    assert.equal(withCid.cid, 'bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi');

    configure({ MEDIA_IPFS_LINKS_ENABLED: 'false' });
    const without = await client.uploadToFilebase({ key: 'cid2.webp', body: Buffer.from('b'), contentType: 'image/webp', resolveCid: true });
    assert.equal(without.cid, undefined);
  });
});

describe('private bucket routing', () => {
  test('private keys go to the private bucket, never the public one, with no-store and no CID', async () => {
    configure({
      MEDIA_PRIVATE_STORE: 's3',
      MEDIA_PRIVATE_S3_BUCKET: 'private-media',
      MEDIA_PRIVATE_S3_ENDPOINT: endpoint,
      MEDIA_IPFS_LINKS_ENABLED: 'true'
    });
    const key = `private/${'1'.repeat(64)}/original.webp`;
    const result = await client.uploadToFilebase({ key, body: Buffer.from('p'), contentType: 'image/webp', resolveCid: true });
    assert.equal(result.cid, undefined);
    assert.ok(objects.has(`/private-media/${key}`));
    assert.ok(![...objects.keys()].some((path) => path.startsWith('/media/')));
    assert.equal(objects.get(`/private-media/${key}`)?.headers['cache-control'], 'private, no-store, max-age=0');

    await client.uploadTransientToFilebase({ body: Buffer.from('raw'), contentType: 'image/png', traceId: 't', private: true });
    assert.ok([...objects.keys()].some((path) => path.startsWith('/private-media/private-transient/')));
  });
});

describe('cache headers', () => {
  test('public objects are immutable, manifests short, private and transient never shared', () => {
    configure({});
    assert.equal(policy.buildPutObjectPolicy('abc.webp', 'image/webp', 'canonical-original').cacheControl, 'public, max-age=31536000, immutable');
    assert.equal(policy.buildPutObjectPolicy('abc-thumb.webp', 'image/webp', 'image-thumbnail').cacheControl, 'public, max-age=31536000, immutable');
    assert.match(policy.buildPutObjectPolicy('abc/hls/master.m3u8', 'application/vnd.apple.mpegurl', 'streaming-manifest').cacheControl, /max-age=60/);
    assert.equal(policy.buildPutObjectPolicy(`private/${'1'.repeat(64)}/original.webp`, 'image/webp', 'canonical-original').cacheControl, 'private, no-store, max-age=0');
    assert.equal(policy.buildPutObjectPolicy('transient-media/t/x', 'image/png', 'transient').cacheControl, 'private, no-store, max-age=0');
  });
});

describe('delivery configuration warnings', () => {
  test('warns when the IPFS gateway is served from the media CDN host', () => {
    configure({ CLOUDFLARE_MEDIA_DOMAIN: 'media.example.org', IPFS_GATEWAY_BASE: 'https://media.example.org/ipfs' });
    assert.ok(client.mediaDeliveryConfigWarnings().some((warning) => warning.includes('Filebase forbids')));

    configure({ CLOUDFLARE_MEDIA_DOMAIN: 'media.example.org', IPFS_GATEWAY_BASE: 'https://ipfs.filebase.io/ipfs' });
    assert.deepEqual(client.mediaDeliveryConfigWarnings(), []);
  });
});
