import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountEventsToMemory } from "../AccountEventsToMemory.js";

const memoryAt = { enabled: true, url: "http://memory:8794/at/webhook/ingress", secret: "s3" } as any;
const logger = { info: vi.fn(), warn: vi.fn() };
const alice = "https://pod.example/alice";
const message = (type: string, principal = alice, topic = "notifications") => ({ topic, principal, payload: { type, id: "7", kinds: ["mention"] } }) as any;
const sentBy = (fetchImpl: any) => fetchImpl.mock.calls.map(([, init]: any) => JSON.parse(init.body).events);

describe("AccountEventsToMemory", () => {
  beforeEach(() => { vi.useFakeTimers(); logger.warn.mockClear(); });
  afterEach(() => { vi.useRealTimers(); });

  it("sends the account and the kind, once each, and nothing of what happened", async () => {
    const fetchImpl = vi.fn(async (_url: any, _init?: any) => new Response("{}"));
    const events = AccountEventsToMemory.from(memoryAt, {}, logger, fetchImpl as any)!;
    events.note(message("notification"));
    events.note(message("marker"));
    events.note(message("chat"));
    events.note(message("anything", alice, "feeds/personal"));
    await vi.advanceTimersByTimeAsync(150);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://memory:8794/at/webhook/account-events");
    expect(init.headers["x-bridge-secret"]).toBe("s3");
    expect(JSON.parse(init.body)).toEqual({ events: [{ account: alice, what: "activity" }, { account: alice, what: "chat" }] });
  });

  it("keeps what Memory couldn't take, and sends it once Memory is back", async () => {
    let up = false;
    const fetchImpl = vi.fn(async (_url: any, _init?: any) => new Response("", { status: up ? 200 : 503 }));
    const events = AccountEventsToMemory.from(memoryAt, {}, logger, fetchImpl as any)!;
    events.note(message("notification"));
    await vi.advanceTimersByTimeAsync(150);
    events.note(message("chat"));
    up = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(sentBy(fetchImpl).at(-1)).toEqual(expect.arrayContaining([{ account: alice, what: "activity" }, { account: alice, what: "chat" }]));
    const calls = fetchImpl.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(calls);
  });

  it("leaves out what Memory refuses, and sends what waits before it stops", async () => {
    const fetchImpl = vi.fn(async (_url: any, _init?: any) => new Response("", { status: 422 }));
    const events = AccountEventsToMemory.from(memoryAt, {}, logger, fetchImpl as any)!;
    events.note(message("notification"));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    events.note(message("chat"));
    await events.stop();
    expect(sentBy(fetchImpl).at(-1)).toEqual([{ account: alice, what: "chat" }]);
  });

  it("is off without Memory, or when turned off", () => {
    expect(AccountEventsToMemory.from({ ...memoryAt, enabled: false }, {}, logger)).toBeNull();
    expect(AccountEventsToMemory.from({ ...memoryAt, url: "http://memory/other" }, {}, logger)).toBeNull();
    expect(AccountEventsToMemory.from(memoryAt, { MEMORY_ACCOUNT_EVENTS: "false" }, logger)).toBeNull();
  });
});
