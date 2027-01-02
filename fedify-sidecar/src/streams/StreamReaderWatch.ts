/**
 * Notices when one of this server's readers stops reading from Redpanda, and tells the operator.
 *
 * Every five minutes each reader's place in a topic is held against what the topic had received 15 minutes
 * before. A reader that is still behind that at two checks in a row is stuck, or too slow to keep up. A quiet
 * topic never counts, since nothing is waiting in it.
 *
 * Any number of sidecars can run at once: each looks at the partitions its own readers hold, and at readers
 * that no sidecar runs any more.
 */
import { Kafka, logLevel, type Admin, type Consumer } from "kafkajs";

/** A reader that hasn't read what arrived before the allowed delay. */
export interface StuckReader {
  group: string;
  /** Empty when the reader never got as far as naming its topics. */
  topic: string;
  waiting: number;
}

export interface OperatorAlert {
  title: string;
  lines: string[];
}

/** The parts of Redis the watch uses. */
export interface AlertStore {
  set(key: string, value: string, mode: "EX", seconds: number, condition: "NX"): Promise<unknown>;
  /** Answers what the key held before. */
  set(key: string, value: string, mode: "EX", seconds: number, condition: "GET"): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
  setex(key: string, seconds: number, value: string): Promise<unknown>;
}

type WatchAdmin = Pick<Admin, "connect" | "disconnect" | "fetchOffsets" | "fetchTopicOffsets" | "fetchTopicOffsetsByTimestamp" | "describeGroups">;

interface WatchLogger {
  info(meta: object, message: string): void;
  warn(meta: object, message: string): void;
  error(meta: object, message: string): void;
}

export interface StreamReaderWatchOptions {
  admin: () => WatchAdmin;
  store: AlertStore;
  /** Tells the operator. Answers false when nobody is set to be told. */
  alert: (alert: OperatorAlert) => Promise<boolean>;
  logger: WatchLogger;
  onLag?: (labels: { group: string; topic: string; partition: string }, waiting: number) => void;
  intervalMs?: number;
  allowedDelayMs?: number;
  now?: () => number;
}

interface FollowedGroup {
  connecting: boolean;
  topics: Set<string>;
  /** What each of this process's consumers in the group holds: topic to partitions. */
  held: Map<Consumer, Record<string, number[]>>;
  /** The next offset to read, by "topic:partition", from what this process finished with. */
  next: Map<string, bigint>;
}

const followed = new Map<string, FollowedGroup>();
const placeOf = (topic: string, partition: number): string => `${topic}:${partition}`;
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** Has the watch look after a consumer. Returns the same consumer; call it before connecting. */
export function followReader(groupId: string, consumer: Consumer): Consumer {
  const group: FollowedGroup = followed.get(groupId) ?? { connecting: false, topics: new Set(), held: new Map(), next: new Map() };
  followed.set(groupId, group);

  const { connect, subscribe, run } = consumer;
  const readUpTo = (topic: string, partition: number, offset: string) => group.next.set(placeOf(topic, partition), BigInt(offset) + 1n);
  /** The reader says itself what it finished with, and can give a batch back with messages left in it. */
  let resolvesByHand = false;
  consumer.connect = async () => {
    group.connecting = true;
    await connect.call(consumer);
  };
  consumer.subscribe = async (subscription) => {
    const topics = "topics" in subscription ? subscription.topics : [subscription.topic];
    for (const topic of topics) if (typeof topic === "string") group.topics.add(topic);
    await subscribe.call(consumer, subscription);
  };
  consumer.run = async (config) => {
    const eachBatch = config?.eachBatch;
    resolvesByHand = eachBatch !== undefined && config?.eachBatchAutoResolve === false;
    await run.call(consumer, !resolvesByHand || !eachBatch ? config : {
      ...config,
      eachBatch: (payload) => eachBatch({
        ...payload,
        resolveOffset: (offset) => {
          payload.resolveOffset(offset);
          readUpTo(payload.batch.topic, payload.batch.partition, offset);
        },
      }),
    });
  };
  // Consumers that stand in for KafkaJS's in tests have no events.
  if (!consumer.events) return consumer;
  consumer.on(consumer.events.GROUP_JOIN, ({ payload }) => {
    group.held.set(consumer, payload.memberAssignment);
  });
  consumer.on(consumer.events.END_BATCH_PROCESS, ({ payload }) => {
    if (!resolvesByHand) readUpTo(payload.topic, payload.partition, payload.lastOffset);
  });
  // KafkaJS disconnects a consumer that crashed too, and joins again if it restarts it.
  consumer.on(consumer.events.DISCONNECT, () => {
    group.held.delete(consumer);
  });
  return consumer;
}

/** Forgets every followed reader. For tests. */
export function forgetReaders(): void {
  followed.clear();
}

const KEY = "stream-reader-alert:v1:";
/** A reader that stays stuck is told about again after this long. */
const REPEAT_SECONDS = 86_400;
/** One that recovers and gets stuck again is not told about within this long. */
const RECOVERED_SECONDS = 3_600;
const TOLD = "told";
const RECOVERED = "recovered";
/** Checks in a row that must fail before Redpanda itself counts as out of reach. */
const FAILURES_BEFORE_ALERT = 3;
const UNREACHABLE = "redpanda";

export class StreamReaderWatch {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private stopped = false;
  private failures = 0;
  /** What was behind at the last check. */
  private suspects = new Set<string>();
  /** Where a topic ended when its reader, which has never saved a place, was first looked at. */
  private readonly firstEnds = new Map<string, bigint>();
  private readonly intervalMs: number;
  private readonly allowedDelayMs: number;
  private readonly now: () => number;

  constructor(private readonly options: StreamReaderWatchOptions) {
    this.intervalMs = options.intervalMs ?? 300_000;
    this.allowedDelayMs = options.allowedDelayMs ?? 900_000;
    this.now = options.now ?? Date.now;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.check()
        .catch((error) => this.options.logger.error({ error: messageOf(error) }, "Checking the Redpanda readers failed"))
        .finally(() => this.schedule());
    }, this.intervalMs);
    this.timer.unref?.();
  }

  /** One check. Public for tests. */
  async check(): Promise<void> {
    if (followed.size === 0) return;
    const admin = this.options.admin();
    let found: { behind: Map<string, StuckReader>; fine: Set<string> };
    try {
      await admin.connect();
      found = await this.look(admin);
    } catch (error) {
      if (this.stopped) return;
      this.failures++;
      this.options.logger.warn({ error: messageOf(error), failures: this.failures }, "Redpanda did not answer the check on its readers");
      if (this.failures >= FAILURES_BEFORE_ALERT && await this.claim(UNREACHABLE)) {
        await this.tell([UNREACHABLE], {
          title: "Redpanda can't be reached",
          lines: [`The sidecar's last ${this.failures} checks got no answer from Redpanda. Posts can't be passed between its services until it is back.`],
        });
      }
      return;
    } finally {
      await admin.disconnect().catch(() => undefined);
    }
    if (this.stopped) return;
    this.failures = 0;
    found.fine.add(UNREACHABLE);

    const stuck = [...found.behind].filter(([place]) => this.suspects.has(place));
    this.suspects = new Set(found.behind.keys());
    await this.reportStuck(stuck);
    await this.reportRecovered([...found.fine]);
  }

  private async look(admin: WatchAdmin): Promise<{ behind: Map<string, StuckReader>; fine: Set<string> }> {
    const behind = new Map<string, StuckReader>();
    const fine = new Set<string>();
    const since = this.now() - this.allowedDelayMs;
    const ends = new Map<string, Promise<{ end: Map<number, bigint>; due: Map<number, bigint> }>>();
    const endsOf = (topic: string) => {
      const known = ends.get(topic);
      if (known) return known;
      const read = (async () => ({
        // Read first, so that `due` is never past an end that was read before newer messages came in.
        due: new Map((await admin.fetchTopicOffsetsByTimestamp(topic, since)).map((entry) => [entry.partition, BigInt(entry.offset)])),
        end: new Map((await admin.fetchTopicOffsets(topic)).map((entry) => [entry.partition, BigInt(entry.offset)])),
      }))();
      ends.set(topic, read);
      return read;
    };

    const groups = [...followed];
    const { groups: described } = await admin.describeGroups(groups.map(([groupId]) => groupId));
    const populated = new Set(described.filter((group) => group.members.length > 0).map((group) => group.groupId));

    let failed: unknown;
    let answered = 0;
    for (const [groupId, group] of groups) {
      if (group.topics.size === 0) {
        if (group.connecting) behind.set(`${groupId}:`, { group: groupId, topic: "", waiting: 0 });
        continue;
      }
      fine.add(`${groupId}:`);
      let saves: Awaited<ReturnType<WatchAdmin["fetchOffsets"]>>;
      try {
        saves = await admin.fetchOffsets({ groupId, topics: [...group.topics] });
        for (const { topic } of saves) await endsOf(topic);
        answered++;
      } catch (error) {
        // One reader's topic can be missing. That must not hide the others.
        failed = error;
        this.options.logger.warn({ group: groupId, error: messageOf(error) }, "Could not check a Redpanda reader");
        continue;
      }
      for (const { topic, partitions } of saves) {
        const { end, due } = await endsOf(topic);
        for (const { partition, offset } of partitions) {
          const held = [...group.held.values()].some((assignment) => assignment[topic]?.includes(partition));
          // Another sidecar holds it, and looks at it.
          if (!held && populated.has(groupId)) continue;
          const place = `${groupId}:${placeOf(topic, partition)}`;
          const last = end.get(partition) ?? 0n;
          const wanted = due.get(partition) ?? last;
          const next = group.next.get(placeOf(topic, partition));
          let saved = BigInt(offset);
          if (saved < 0n) {
            // Nothing saved yet: what the topic held before the first look isn't counted.
            if (!this.firstEnds.has(place)) this.firstEnds.set(place, last);
            saved = this.firstEnds.get(place)!;
          }
          // The last few messages of a quiet topic can be read and not saved yet.
          const position = next !== undefined && next > saved ? next : saved;
          const waiting = Number(last > position ? last - position : 0n);
          this.options.onLag?.({ group: groupId, topic, partition: String(partition) }, waiting);
          if (position < wanted) behind.set(place, { group: groupId, topic, waiting });
          else fine.add(place);
        }
      }
    }
    if (failed !== undefined && answered === 0) throw failed;
    return { behind, fine };
  }

  private async reportStuck(stuck: Array<[string, StuckReader]>): Promise<void> {
    if (stuck.length === 0) return;
    this.options.logger.error({ readers: stuck.map(([, reader]) => reader) }, "Redpanda readers are stuck or too slow");
    const claimed: Array<[string, StuckReader]> = [];
    for (const entry of stuck) if (await this.claim(entry[0])) claimed.push(entry);
    if (claimed.length === 0) return;
    await this.tell(claimed.map(([place]) => place), {
      title: "A service stopped reading from Redpanda",
      lines: [
        ...describe(claimed.map(([, reader]) => reader), this.allowedDelayMs),
        "Messages are kept until the topic's limit, so nothing is lost yet. The sidecar's log says why under the reader's name, and redeploying the sidecar starts its readers again.",
      ],
    });
  }

  private async reportRecovered(fine: string[]): Promise<void> {
    const recovered: string[] = [];
    for (const place of fine) {
      try {
        if (await this.options.store.get(KEY + place) !== TOLD) continue;
        // Only the sidecar that changes it says so, when several see the recovery at once.
        if (await this.options.store.set(KEY + place, RECOVERED, "EX", RECOVERED_SECONDS, "GET") === TOLD) recovered.push(place);
      } catch (error) {
        this.options.logger.warn({ error: messageOf(error) }, "Could not read which readers were reported");
        return;
      }
    }
    if (recovered.length === 0) return;
    this.options.logger.info({ readers: recovered }, "Redpanda readers are reading again");
    const names = [...new Set(recovered.map((place) => place === UNREACHABLE ? "Redpanda answers again." : `${place.replace(/:[^:]*(:\d+)?$/, "")} is reading again.`))];
    if (await this.send({ title: "Redpanda's readers are working again", lines: names })) return;
    // Not passed on: the next check says it again.
    for (const place of recovered) await this.options.store.setex(KEY + place, REPEAT_SECONDS, TOLD).catch(() => undefined);
  }

  /** True for the one sidecar that is to tell the operator, once a day for each place. */
  private async claim(place: string): Promise<boolean> {
    try {
      return await this.options.store.set(KEY + place, TOLD, "EX", REPEAT_SECONDS, "NX") === "OK";
    } catch (error) {
      this.options.logger.warn({ error: messageOf(error) }, "Could not note that a reader was reported");
      return false;
    }
  }

  /** Tells the operator, and leaves the places to be told about at the next check when that fails. */
  private async tell(places: string[], alert: OperatorAlert): Promise<void> {
    if (await this.send(alert)) return;
    for (const place of places) await this.options.store.del(KEY + place).catch(() => undefined);
  }

  private async send(alert: OperatorAlert): Promise<boolean> {
    try {
      if (!await this.options.alert(alert)) {
        this.options.logger.warn({ title: alert.title }, "No operator address is set, so this alert is only in the log");
      }
      return true;
    } catch (error) {
      this.options.logger.warn({ title: alert.title, error: messageOf(error) }, "The alert could not be passed on");
      return false;
    }
  }
}

/** Starts the watch over every reader of this process. */
export function startStreamReaderWatch({ brokers, clientId, ...options }: Omit<StreamReaderWatchOptions, "admin"> & { brokers: string[]; clientId: string }): StreamReaderWatch {
  const kafka = new Kafka({ clientId: `${clientId}-reader-watch`, brokers, logLevel: logLevel.NOTHING, retry: { initialRetryTime: 300, retries: 3 } });
  const watch = new StreamReaderWatch({ ...options, admin: () => kafka.admin() });
  watch.start();
  return watch;
}

function describe(readers: StuckReader[], allowedDelayMs: number): string[] {
  const totals = new Map<string, StuckReader>();
  for (const reader of readers) {
    const key = placeOf(reader.group, 0) + reader.topic;
    const known = totals.get(key);
    if (known) known.waiting += reader.waiting;
    else totals.set(key, { ...reader });
  }
  const minutes = Math.round(allowedDelayMs / 60_000);
  return [...totals.values()].map(({ group, topic, waiting }) => topic
    ? `${group} has not read messages on ${topic} that are over ${minutes} minutes old. ${waiting.toLocaleString("en-US")} are waiting.`
    : `${group} could not start reading.`);
}

/** Passes an alert to the Pod, which mails it to its operator. Answers false when no operator address is set there. */
export function operatorAlertToPod(options: { podUrl: string; token: string; fetchImpl?: typeof fetch }): (alert: OperatorAlert) => Promise<boolean> {
  const url = `${options.podUrl.replace(/\/+$/, "")}/api/internal/operator-alerts`;
  const request = options.fetchImpl ?? fetch;
  return async (alert) => {
    const response = await request(url, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${options.token}` },
      body: JSON.stringify(alert),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`the Pod answered ${response.status}`);
    }
    const body = await response.json() as { sent?: unknown };
    return body.sent === true;
  };
}
