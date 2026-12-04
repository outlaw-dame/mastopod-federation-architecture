/** What every AtListBlockSubscriptionStore must do (in-memory here; Redis in its integration test). */
import { expect } from "vitest";
import type { AtListBlockSubscriptionStore } from "../AtListBlockSubscriptionStore.js";

export async function expectListBlockSubscriptionContract(
  store: AtListBlockSubscriptionStore,
  ids: { alice: string; bob: string; list: string; other: string },
): Promise<void> {
  const { alice, bob, list, other } = ids;
  const sorted = async (values: Promise<string[]>) => [...(await values)].sort();
  expect(await store.put(alice, "a", list)).toBe(true);
  expect(await store.put(alice, "a", list)).toBe(false);
  expect(await store.put(alice, "b", list)).toBe(true);
  expect(await store.put(bob, "c", list)).toBe(true);
  expect(await sorted(store.subscribersOf(list))).toEqual([alice, bob].sort());
  expect(await store.remove(alice, "a")).toBe(list);
  expect(await store.listsOf(alice)).toEqual([list]); // "b" still subscribes alice
  await store.remove(alice, "b");
  expect(await store.listsOf(alice)).toEqual([]);
  expect(await store.allLists()).toEqual([list]); // bob still subscribes
  // A record that changes its list moves to the other list.
  expect(await store.put(bob, "c", other)).toBe(true);
  expect(await store.subscribersOf(list)).toEqual([]);
  expect(await store.listsOf(bob)).toEqual([other]);
  expect(await store.allLists()).toEqual([other]);
  expect(await store.remove(bob, "c")).toBe(other);
  expect(await store.allLists()).toEqual([]);
  expect(await store.remove(bob, "c")).toBeNull();
}
