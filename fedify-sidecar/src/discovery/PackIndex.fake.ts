/** Tests only: an in-memory stand-in for the Valkey commands PackIndex uses. */
import type { PackIndexMulti, PackIndexRedis } from "./PackIndex.js";

/** Just enough of ioredis for the index: strings and sorted sets. */
export class FakePackRedis implements PackIndexRedis {
  readonly strings = new Map<string, string>();
  readonly zsets = new Map<string, Map<string, number>>();
  async get(key: string) { return this.strings.get(key) ?? null; }
  async mget(...keys: string[]) { return keys.map((key) => this.strings.get(key) ?? null); }
  async zrevrange(key: string, start: number, stop: number) {
    const members = [...(this.zsets.get(key) ?? new Map()).entries()].sort((a, b) => b[1] - a[1]).map(([m]) => m);
    return members.slice(start, stop < 0 ? members.length + stop + 1 : stop + 1);
  }
  multi(): PackIndexMulti {
    const ops: (() => void)[] = [];
    const zset = (key: string) => {
      let set = this.zsets.get(key);
      if (!set) { set = new Map(); this.zsets.set(key, set); }
      return set;
    };
    const multi: PackIndexMulti = {
      set: (key, value) => { ops.push(() => this.strings.set(key, value)); return multi; },
      del: (key) => { ops.push(() => this.strings.delete(key)); return multi; },
      zadd: (key, score, member) => { ops.push(() => zset(key).set(member, score)); return multi; },
      zrem: (key, member) => { ops.push(() => zset(key).delete(member)); return multi; },
      zremrangebyrank: (key, start, stop) => {
        ops.push(() => {
          const set = zset(key);
          const ascending = [...set.entries()].sort((a, b) => a[1] - b[1]).map(([m]) => m);
          const end = stop < 0 ? ascending.length + stop : stop;
          if (end < start) return;
          for (const member of ascending.slice(start, end + 1)) set.delete(member);
        });
        return multi;
      },
      expire: () => multi,
      exec: async () => { for (const op of ops) op(); return []; },
    };
    return multi;
  }
}
