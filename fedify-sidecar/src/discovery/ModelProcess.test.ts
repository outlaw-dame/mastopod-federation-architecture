import { describe, expect, it, vi } from "vitest";
import { ModelProcess, type ModelRequest, type TopicProcess } from "./ModelProcess.js";

function setup(idleMs = 5) {
  const children: { sent: (ModelRequest & { id: number })[]; stop: ReturnType<typeof vi.fn>; message(raw: unknown): void; end(reason: string): void }[] = [];
  const start = (): TopicProcess => {
    const child = { sent: [] as (ModelRequest & { id: number })[], stop: vi.fn(), message: (_raw: unknown) => {}, end: (_reason: string) => {} };
    children.push(child);
    return { send: (message) => { child.sent.push(message); }, onMessage: (l) => { child.message = l; }, onEnd: (l) => { child.end = l; }, stop: child.stop };
  };
  return { model: new ModelProcess({ start, idleMs }), children };
}

describe("ModelProcess", () => {
  it("serves several askers with one process, and ends it only when nobody waits any more", async () => {
    const { model, children } = setup();
    const topic = model.ask({ texts: ["a"] }, 1000), sense = model.ask({ texts: ["b"], about: "sense" }, 1000);
    const [child] = children;
    expect(child!.sent).toEqual([{ id: 1, texts: ["a"] }, { id: 2, texts: ["b"], about: "sense" }]);
    child!.message({ id: 2, answers: ["second"] });
    expect(await sense).toMatchObject({ answers: ["second"] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(child!.stop).not.toHaveBeenCalled();
    child!.message({ id: 1, answers: ["first"] });
    expect(await topic).toMatchObject({ answers: ["first"] });
    await vi.waitFor(() => expect(child!.stop).toHaveBeenCalledTimes(1));
    void model.ask({ texts: ["c"] }, 1000);
    expect(children).toHaveLength(2);
  });

  it("tells every asker when the process ends or is stopped", async () => {
    const { model, children } = setup();
    const lost = [model.ask({ texts: ["a"] }, 1000), model.ask({ texts: ["b"] }, 1000)];
    children[0]!.end("ended with SIGKILL");
    for (const ask of lost) await expect(ask).rejects.toThrow("SIGKILL");
    const stopped = model.ask({ texts: ["c"] }, 1000);
    model.stop();
    await expect(stopped).rejects.toThrow("stopped");
    await expect(model.ask({ texts: ["d"] }, 5)).rejects.toThrow("in time");
    expect(children.at(-1)!.stop).toHaveBeenCalledTimes(1);
    void model.ask({ texts: ["e"] }, 1000).catch(() => undefined);
    expect(children).toHaveLength(4);
  });
});
