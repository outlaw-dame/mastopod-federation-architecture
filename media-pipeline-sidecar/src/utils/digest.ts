import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

function base58btcEncode(bytes: Uint8Array): string {
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) zeros += 1;
  const digits: number[] = [];
  for (let index = zeros; index < bytes.length; index += 1) {
    let carry = bytes[index];
    for (let position = 0; position < digits.length; position += 1) {
      carry += digits[position] << 8;
      digits[position] = carry % 58;
      carry = Math.floor(carry / 58);
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = Math.floor(carry / 58);
    }
  }
  return '1'.repeat(zeros) + digits.reverse().map((digit) => BASE58_ALPHABET[digit]).join('');
}

/**
 * digestMultibase as Data Integrity and FEP-1311 define it: multibase
 * (base58btc, prefix `z`) of a multihash (sha2-256 = 0x12, length 0x20).
 * The ATProto blob CID of the same bytes carries the same multihash, so the
 * two protocols name one canonical asset.
 */
export function sha256HexToDigestMultibase(value?: string): string | undefined {
  if (!value || !/^[a-fA-F0-9]{64}$/.test(value)) {
    return undefined;
  }

  const multihash = Buffer.concat([Buffer.from([0x12, 0x20]), Buffer.from(value.toLowerCase(), 'hex')]);
  return `z${base58btcEncode(multihash)}`;
}

export function sha256Buffer(input: Buffer): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export async function sha256File(filePath: string): Promise<string> {
  const hash = crypto.createHash('sha256');

  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.once('error', reject);
    stream.once('end', resolve);
  });

  return hash.digest('hex');
}
