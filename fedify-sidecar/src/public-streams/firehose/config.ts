/**
 * The opt-in direct firehose: a separate Redpanda broker that holds only the
 * public part of each offered stream, which approved servers and apps read
 * directly over Kafka (SASL/SCRAM, TLS), each limited by ACLs to its streams.
 *
 * The broker that carries this provider's own traffic is never exposed: the
 * public broker holds nothing but `public.<stream>.v1` topics, written here.
 *
 * Off until the public broker exists (PUBLIC_FIREHOSE_BROKERS set);
 * PUBLIC_FIREHOSE=false turns it off when it does.
 *
 *   PUBLIC_FIREHOSE_BROKERS            the public broker on the private network, e.g. redpanda-public.railway.internal:9092
 *   PUBLIC_FIREHOSE_ADMIN_URL          its admin API, e.g. http://redpanda-public.railway.internal:9644
 *   PUBLIC_FIREHOSE_SUPERUSER          the writer's SCRAM user (SCRAM-SHA-512)
 *   PUBLIC_FIREHOSE_SUPERUSER_PASSWORD
 *   PUBLIC_FIREHOSE_PUBLIC_ADDRESS     host:port subscribers connect to (the TCP proxy)
 *   PUBLIC_FIREHOSE_CA_PEM             the CA that signed the public listener's certificate, handed to subscribers
 *   PUBLIC_FIREHOSE_RETENTION_HOURS    how long each public topic keeps records (default and most: 72)
 *   PUBLIC_FIREHOSE_RETENTION_MB       most each public topic keeps on disk, whatever the age (default 1024)
 *   PUBLIC_FIREHOSE_MIRROR_GROUP_ID    consumer group that copies records over (default public-firehose-mirror-v1)
 */
import { isPublicStreamName, type PublicStreamName } from "../catalog.js";

export interface PublicFirehoseConfig {
  brokers: string[];
  adminUrl: string;
  superuser: string;
  superuserPassword: string;
  publicAddress: string;
  caPem: string;
  retentionMs: number;
  retentionBytes: number;
  mirrorGroupId: string;
}

export function publicTopicName(stream: PublicStreamName): string {
  return `public.${stream}.v1`;
}

export function streamOfPublicTopic(topic: string): PublicStreamName | null {
  const match = /^public\.(.+)\.v1$/.exec(topic);
  return match && isPublicStreamName(match[1]) ? match[1] : null;
}

/** The config, or null when the direct firehose is off or not set up. Throws when set up halfway. */
export function publicFirehoseConfigFromEnv(env: NodeJS.ProcessEnv = process.env): PublicFirehoseConfig | null {
  if ((env["PUBLIC_FIREHOSE"] ?? "").trim().toLowerCase() === "false") return null;
  const brokers = (env["PUBLIC_FIREHOSE_BROKERS"] ?? "").split(",").map((b) => b.trim()).filter(Boolean);
  if (brokers.length === 0) return null;
  const need = (name: string): string => {
    const value = (env[name] ?? "").trim();
    if (!value) throw new Error(`PUBLIC_FIREHOSE_BROKERS is set but ${name} is not`);
    return value;
  };
  const adminUrl = need("PUBLIC_FIREHOSE_ADMIN_URL").replace(/\/+$/, "");
  if (!/^https?:\/\/[^/]+$/.test(adminUrl)) throw new Error("PUBLIC_FIREHOSE_ADMIN_URL must be http(s)://host[:port]");
  const publicAddress = need("PUBLIC_FIREHOSE_PUBLIC_ADDRESS");
  if (!/^[A-Za-z0-9.-]+:\d{1,5}$/.test(publicAddress)) throw new Error("PUBLIC_FIREHOSE_PUBLIC_ADDRESS must be host:port");
  const hours = Number(env["PUBLIC_FIREHOSE_RETENTION_HOURS"] ?? "");
  const mb = Number(env["PUBLIC_FIREHOSE_RETENTION_MB"] ?? "");
  return {
    brokers,
    adminUrl,
    superuser: need("PUBLIC_FIREHOSE_SUPERUSER"),
    superuserPassword: need("PUBLIC_FIREHOSE_SUPERUSER_PASSWORD"),
    publicAddress,
    caPem: need("PUBLIC_FIREHOSE_CA_PEM").replace(/\\n/g, "\n"),
    retentionMs: (Number.isInteger(hours) && hours >= 1 && hours <= 72 ? hours : 72) * 3_600_000,
    retentionBytes: (Number.isInteger(mb) && mb >= 64 && mb <= 65_536 ? mb : 1_024) * 1_048_576,
    mirrorGroupId: (env["PUBLIC_FIREHOSE_MIRROR_GROUP_ID"] ?? "").trim() || "public-firehose-mirror-v1",
  };
}
