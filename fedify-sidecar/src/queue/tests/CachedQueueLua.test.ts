import { afterEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { cachedQueueLua } from "../cached-queue-lua.js";
type Client = Parameters<ReturnType<typeof cachedQueueLua>>[0];
const script="return 7";
const options={keys:["fixture"],arguments:[]};
function client() {
  const evalMock=vi.fn().mockResolvedValue(7);
  const shaMock=vi.fn().mockResolvedValue(7);
  return {evalMock,shaMock,client:{eval:evalMock,evalSha:shaMock} as unknown as Client};
}
afterEach(()=>vi.unstubAllEnvs());
describe("cached queue Lua",()=>{
  it("defaults to EVAL for existing restricted deployments",async()=>{
    vi.stubEnv("QUEUE_CACHED_LUA","false");
    const c=client();
    await expect(cachedQueueLua(script)(c.client,options)).resolves.toBe(7);
    expect(c.evalMock).toHaveBeenCalledWith(script,options);
    expect(c.shaMock).not.toHaveBeenCalled();
  });
  it("uses stable Redis script identifier when enabled",async()=>{
    vi.stubEnv("QUEUE_CACHED_LUA","true");
    const c=client();
    await expect(cachedQueueLua(script)(c.client,options)).resolves.toBe(7);
    expect(c.shaMock).toHaveBeenCalledWith(createHash("sha1").update(script).digest("hex"),options);
    expect(c.evalMock).not.toHaveBeenCalled();
  });
  it("falls back exactly once for an authoritative NOSCRIPT",async()=>{
    vi.stubEnv("QUEUE_CACHED_LUA","true");
    const c=client();
    c.shaMock.mockRejectedValueOnce(Error("NOSCRIPT No matching script. Please use EVAL."));
    await expect(cachedQueueLua(script)(c.client,options)).resolves.toBe(7);
    expect(c.evalMock).toHaveBeenCalledTimes(1);
  });
  it.each(["Socket closed unexpectedly","timeout","NOPERM EVALSHA","ERR script failed"])("does not replay ambiguous or unauthorized operations: %s",async(message)=>{
    vi.stubEnv("QUEUE_CACHED_LUA","true");
    const c=client();
    c.shaMock.mockRejectedValueOnce(Error(message));
    await expect(cachedQueueLua(script)(c.client,options)).rejects.toThrow(message);
    expect(c.evalMock).not.toHaveBeenCalled();
  });
});
