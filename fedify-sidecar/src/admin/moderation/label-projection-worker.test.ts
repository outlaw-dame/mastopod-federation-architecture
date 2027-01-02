import {afterEach,describe,expect,it,vi} from "vitest";
import {runLabelProjectionWorker} from "./label-projection-worker.js";
// Vitest's fake clock does not cover node:timers/promises, so build its
// abortable setTimeout on the global one, which the clock does control.
vi.mock("node:timers/promises",()=>({
  setTimeout:(ms:number,value?:unknown,{signal}:{signal?:AbortSignal}={})=>new Promise((resolve,reject)=>{
    if(signal?.aborted)return reject(signal.reason);
    const abort=()=>{clearTimeout(timer);reject(signal?.reason);};
    const timer=setTimeout(()=>{signal?.removeEventListener("abort",abort);resolve(value);},ms);
    signal?.addEventListener("abort",abort,{once:true});
  }),
}));
const caughtUp={cursor:1,head:1,pages:0,caughtUp:true};
const lag={cursor:1,head:2,pages:1,caughtUp:false};
describe("provider-owned label projection lifecycle",()=>{
  afterEach(()=>vi.useRealTimers());
  it("uses bounded catch-up and idle polling, then cancels the timer",async()=>{
    vi.useFakeTimers();
    const control=new AbortController();
    const advance=vi.fn().mockResolvedValueOnce(lag).mockResolvedValue(caughtUp);
    const task=runLabelProjectionWorker(advance,control.signal,{idleMs:1000,catchUpMs:50});
    await vi.advanceTimersByTimeAsync(49);expect(advance).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);expect(advance).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(999);expect(advance).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    control.abort();await task;expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(10000);expect(advance).toHaveBeenCalledTimes(2);
  });
  it("does not overlap ticks or detach pending work on cancellation",async()=>{
    vi.useFakeTimers();
    const control=new AbortController();
    let finish:(value:typeof caughtUp)=>void=()=>{};
    const advance=vi.fn(()=>new Promise<typeof caughtUp>(resolve=>{finish=resolve;}));
    let settled=false;
    const task=runLabelProjectionWorker(advance,control.signal).then(()=>{settled=true;});
    await vi.advanceTimersByTimeAsync(10000);
    expect(advance).toHaveBeenCalledTimes(1);
    control.abort();await Promise.resolve();expect(settled).toBe(false);
    finish(caughtUp);await task;
    expect(settled).toBe(true);expect(advance).toHaveBeenCalledTimes(1);
  });
  it("retries only known transient errors with bounded backoff and stops at the budget",async()=>{
    vi.useFakeTimers();
    const control=new AbortController();
    const error=Object.assign(Error("connection interrupted"),{code:"ECONNRESET"});
    const advance=vi.fn().mockRejectedValue(error);
    const task=runLabelProjectionWorker(advance,control.signal,{retryBaseMs:100,retryMaxMs:200,maxConsecutiveErrors:3});
    const terminal=expect(task).rejects.toBe(error);
    await vi.advanceTimersByTimeAsync(99);expect(advance).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30);expect(advance).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(200);expect(advance).toHaveBeenCalledTimes(3);
    await terminal;
    await vi.advanceTimersByTimeAsync(10000);expect(advance).toHaveBeenCalledTimes(3);
  });
  it("never retries generation closure, integrity failure or unknown errors",async()=>{
    vi.useFakeTimers();
    const control=new AbortController();
    for(const message of ["LABEL_NEGATION_GENERATION_FENCE","LABEL_PUBLICATION_IDENTITY_INDEX_MISMATCH","unknown outcome"]){
      const advance=vi.fn().mockRejectedValue(Error(message));
      await expect(runLabelProjectionWorker(advance,control.signal)).rejects.toThrow(message);
      await vi.advanceTimersByTimeAsync(10000);expect(advance).toHaveBeenCalledTimes(1);
    }
    const advance=vi.fn().mockResolvedValue(caughtUp);
    await expect(runLabelProjectionWorker(advance,control.signal,{idleMs:0})).rejects.toThrow("Invalid");
    control.abort();await runLabelProjectionWorker(advance,control.signal);
    expect(advance).not.toHaveBeenCalled();
  });
});
