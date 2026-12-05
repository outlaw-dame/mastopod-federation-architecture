import * as zlib from 'node:zlib';
import kafkaJs from 'kafkajs';
import { config, type RedpandaCompression } from '../config/config';
import { logger } from '../logger';
import { retryAsync } from '../utils/retry';

const { Kafka, CompressionTypes, CompressionCodecs } = kafkaJs;

const kafka = new Kafka({ brokers: config.redpanda.brokers });
const producer = kafka.producer();
let isConnected = false;

let zstdRegistered = false;

type ZstdZlib = typeof zlib & {
  zstdCompressSync?: (buffer: Buffer, options?: Record<string, unknown>) => Buffer;
  zstdDecompressSync?: (buffer: Buffer) => Buffer;
};

/**
 * KafkaJS compression for media events. gzip (default) is built into every
 * KafkaJS consumer, the fedify-sidecar's included, so nothing has to change
 * on the reading side: a media.asset.created.v1 event came out ~71% smaller.
 * zstd needs Node's built-in zstd here and a zstd codec on every consumer
 * (the fedify-sidecar registers one when REDPANDA_COMPRESSION=zstd); without
 * Node zstd it falls back to gzip.
 */
export function resolveMediaEventCompression(
  name: RedpandaCompression = config.redpanda.compression
): { name: RedpandaCompression; type?: kafkaJs.CompressionTypes } {
  if (name === 'none') return { name };
  if (name === 'zstd') {
    const z = zlib as ZstdZlib;
    if (typeof z.zstdCompressSync === 'function' && typeof z.zstdDecompressSync === 'function') {
      // KafkaJS ships a ZSTD placeholder that throws; replace it once.
      if (!zstdRegistered) {
        zstdRegistered = true;
        const compress = z.zstdCompressSync.bind(zlib);
        const decompress = z.zstdDecompressSync.bind(zlib);
        CompressionCodecs[CompressionTypes.ZSTD] = () => ({
          compress: async (encoder: { buffer: Buffer }) => compress(encoder.buffer),
          decompress: async (buffer: Buffer) => decompress(buffer)
        });
      }
      return { name, type: CompressionTypes.ZSTD };
    }
    logger.warn({ node: process.versions.node }, 'redpanda-zstd-unavailable-using-gzip');
  }
  return { name: 'gzip', type: CompressionTypes.GZIP };
}

let compression: ReturnType<typeof resolveMediaEventCompression> | undefined;

export async function publishMediaEvent(topic: string, payload: unknown): Promise<void> {
  if (!config.redpanda.enabled || config.redpanda.brokers.length === 0) return;
  compression ??= resolveMediaEventCompression();
  const type = compression.type;

  await retryAsync(async () => {
    if (!isConnected) {
      await producer.connect();
      isConnected = true;
    }

    await producer.send({
      topic,
      ...(type === undefined ? {} : { compression: type }),
      messages: [{ value: JSON.stringify(payload) }]
    });
  }, {
    retries: 3,
    baseDelayMs: 400,
    maxDelayMs: 4000
  });
}
