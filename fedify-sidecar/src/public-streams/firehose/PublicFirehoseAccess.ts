/**
 * Accounts on the public broker for approved servers and apps.
 *
 * Each is a SCRAM-SHA-512 user that may only read the public topics of its
 * streams and use consumer groups named with its own prefix. Nothing grants
 * it any write, any other topic, or any cluster operation. Its password is
 * returned once and never kept here.
 */
import { randomBytes } from "node:crypto";
import type { Redis } from "ioredis";
import kafkajs, { type AclEntry, type Kafka } from "kafkajs";
import { isPublicStreamName, type PublicStreamName } from "../catalog.js";
import { publicTopicName, type PublicFirehoseConfig } from "./config.js";

// kafkajs is CommonJS: Node's ESM loader cannot see these enums as named exports.
const { AclOperationTypes, AclPermissionTypes, AclResourceTypes, ResourcePatternTypes } = kafkajs;
type AclOperationTypes = kafkajs.AclOperationTypes;
type AclResourceTypes = kafkajs.AclResourceTypes;
type ResourcePatternTypes = kafkajs.ResourcePatternTypes;

export interface FirehoseSubscriber {
  username: string;
  kind: "server" | "app";
  label: string;
  streams: PublicStreamName[];
  createdAt: string;
  approvedBy?: string;
  appId?: string;
}

/** A username Redpanda and the ACLs accept, and that no one else's prefix can cover. */
export function newUsername(): string {
  return `fh-${randomBytes(9).toString("hex")}`;
}

export function groupPrefix(username: string): string {
  return `${username}.`;
}

/** Exactly what a subscriber may do: read and describe its topics, use its own groups. */
export function subscriberAcls(username: string, streams: readonly PublicStreamName[]): AclEntry[] {
  const principal = `User:${username}`;
  const entry = (resourceType: AclResourceTypes, resourceName: string, patternType: ResourcePatternTypes, operation: AclOperationTypes): AclEntry => ({
    resourceType, resourceName, resourcePatternType: patternType, principal, host: "*", operation, permissionType: AclPermissionTypes.ALLOW,
  });
  const acls: AclEntry[] = [];
  for (const stream of streams) {
    acls.push(entry(AclResourceTypes.TOPIC, publicTopicName(stream), ResourcePatternTypes.LITERAL, AclOperationTypes.READ));
    acls.push(entry(AclResourceTypes.TOPIC, publicTopicName(stream), ResourcePatternTypes.LITERAL, AclOperationTypes.DESCRIBE));
  }
  acls.push(entry(AclResourceTypes.GROUP, groupPrefix(username), ResourcePatternTypes.PREFIXED, AclOperationTypes.READ));
  acls.push(entry(AclResourceTypes.GROUP, groupPrefix(username), ResourcePatternTypes.PREFIXED, AclOperationTypes.DESCRIBE));
  return acls;
}

const MAX_SUBSCRIBERS = 1_000;

function cleanText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return text ? text.slice(0, max) : undefined;
}

export class PublicFirehoseAccess {
  private readonly indexKey: string;

  constructor(
    private readonly config: PublicFirehoseConfig,
    private readonly kafka: Kafka,
    private readonly redis: Redis,
    private readonly fetchImpl: typeof fetch = fetch,
    prefix = "pubfirehose:v1",
  ) {
    this.indexKey = `${prefix}:subscribers`;
  }

  private adminHeaders(): Record<string, string> {
    const basic = Buffer.from(`${this.config.superuser}:${this.config.superuserPassword}`, "utf8").toString("base64");
    return { authorization: `Basic ${basic}`, "content-type": "application/json" };
  }

  private async adminCall(method: "POST" | "DELETE", path: string, body?: unknown): Promise<void> {
    const response = await this.fetchImpl(`${this.config.adminUrl}${path}`, {
      method,
      headers: this.adminHeaders(),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10_000),
    });
    // Deleting a user that is already gone is not an error.
    if (!response.ok && !(method === "DELETE" && response.status === 404)) {
      throw new Error(`Public broker admin API answered ${response.status} to ${method} ${path.split("/").slice(0, 4).join("/")}`);
    }
  }

  async create(input: { kind: "server" | "app"; label: unknown; streams: PublicStreamName[]; approvedBy?: unknown; appId?: unknown }): Promise<{
    subscriber: FirehoseSubscriber;
    connection: { bootstrapServers: string; securityProtocol: "SASL_SSL"; saslMechanism: "SCRAM-SHA-512"; username: string; password: string; caPem: string; topics: string[]; consumerGroupPrefix: string };
  }> {
    const streams = [...new Set(input.streams)].filter(isPublicStreamName);
    if (streams.length === 0) throw new Error("A subscriber needs at least one stream");
    const label = cleanText(input.label, 120);
    if (!label) throw new Error("label is required");
    const approvedBy = cleanText(input.approvedBy, 2048);
    const appId = cleanText(input.appId, 2048);
    if (input.kind === "app" && (!approvedBy || !appId)) throw new Error("An app subscriber needs approvedBy and appId");
    if ((await this.redis.hlen(this.indexKey)) >= MAX_SUBSCRIBERS) throw new Error("Too many subscribers; remove some first");

    const username = newUsername();
    const password = randomBytes(32).toString("base64url");
    const subscriber: FirehoseSubscriber = {
      username,
      kind: input.kind,
      label,
      streams,
      createdAt: new Date().toISOString(),
      ...(input.kind === "app" ? { approvedBy: approvedBy!, appId: appId! } : {}),
    };
    // Record first, so a half-made account can always be found and removed.
    await this.redis.hset(this.indexKey, username, JSON.stringify(subscriber));
    try {
      await this.adminCall("POST", "/v1/security/users", { username, password, algorithm: "SCRAM-SHA-512" });
      const admin = this.kafka.admin();
      await admin.connect();
      try {
        await admin.createAcls({ acl: subscriberAcls(username, streams) });
      } finally {
        await admin.disconnect();
      }
    } catch (error) {
      await this.remove(username).catch(() => undefined);
      throw error;
    }
    return {
      subscriber,
      connection: {
        bootstrapServers: this.config.publicAddress,
        securityProtocol: "SASL_SSL",
        saslMechanism: "SCRAM-SHA-512",
        username,
        password,
        caPem: this.config.caPem,
        topics: streams.map(publicTopicName),
        consumerGroupPrefix: groupPrefix(username),
      },
    };
  }

  async list(): Promise<FirehoseSubscriber[]> {
    const all = await this.redis.hgetall(this.indexKey);
    return Object.values(all)
      .map((raw) => { try { return JSON.parse(raw) as FirehoseSubscriber; } catch { return null; } })
      .filter((s): s is FirehoseSubscriber => !!s)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  async get(username: string): Promise<FirehoseSubscriber | null> {
    const raw = await this.redis.hget(this.indexKey, username);
    if (!raw) return null;
    try { return JSON.parse(raw) as FirehoseSubscriber; } catch { return null; }
  }

  /** Remove the account and every ACL naming it. With `onlyApp`, only that account's own app subscriber. */
  async remove(username: string, onlyApp?: { approvedBy: string; appId?: string }): Promise<boolean> {
    if (!/^fh-[0-9a-f]{18}$/.test(username)) return false;
    const subscriber = await this.get(username);
    if (!subscriber) return false;
    if (onlyApp && (subscriber.kind !== "app" || subscriber.approvedBy !== onlyApp.approvedBy ||
        (onlyApp.appId !== undefined && subscriber.appId !== onlyApp.appId))) return false;
    // The account goes first: without it, no leftover ACL can be used.
    await this.adminCall("DELETE", `/v1/security/users/${encodeURIComponent(username)}`);
    const admin = this.kafka.admin();
    await admin.connect();
    try {
      await admin.deleteAcls({
        filters: [{
          resourceType: AclResourceTypes.ANY, resourcePatternType: ResourcePatternTypes.ANY,
          principal: `User:${username}`, host: "*", operation: AclOperationTypes.ANY, permissionType: AclPermissionTypes.ANY,
        }],
      });
    } finally {
      await admin.disconnect();
    }
    await this.redis.hdel(this.indexKey, username);
    return true;
  }
}
