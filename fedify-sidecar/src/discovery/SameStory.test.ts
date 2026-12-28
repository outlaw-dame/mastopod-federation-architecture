import { describe, expect, it, vi } from "vitest";
import type { DiscoveryCache } from "./AccountConsent.js";
import { type Headline, headlineOf, SameStory, type Subject, tellingWords } from "./SameStory.js";

/** A vector at an angle: two of them are as alike as the cosine of the angle between them. */
const at = (degrees: number) => ({ vector: Array.from({ length: 768 }, (_, i) => (i === 0 ? Math.cos(degrees * Math.PI / 180) : i === 1 ? Math.sin(degrees * Math.PI / 180) : 0) * 3) });

function setup(angles: Record<string, number>, answer?: () => unknown) {
  const store = new Map<string, string>();
  const cache: DiscoveryCache = { get: async (key) => store.get(key) ?? null, set: async (key, value) => { store.set(key, value); return "OK"; } };
  const ask = vi.fn(async ({ texts }: { texts: string[] }) => ({ answers: answer ? answer() : texts.map((text) => at(angles[text]!)) }));
  const logger = { warn: vi.fn() };
  let now = 0;
  const story = new SameStory({ cache, process: { ask: ask as never }, language: async (text) => (text.includes("Unklar") ? null : text.includes("Strompreis") ? "de" : text.includes("Nieuws") ? "nl" : "en"), now: () => now, logger });
  const settled = async (pages: Headline[]) => {
    await story.group(pages);
    await vi.waitFor(async () => expect((await story.group(pages)).complete).toBe(true));
    return (await story.group(pages)).stories;
  };
  return { story, ask, logger, settled, later: (ms: number) => { now += ms; } };
}
const page = (site: string, title: string) => ({ url: `https://${site}/a`, title });

describe("the same story", () => {
  it("is told by pages of different sites with close headlines that share telling words", async () => {
    const quake = "Earthquake shakes Hokkaido", again = "Hokkaido earthquake injures dozens", other = "Earthquake drill in Hokkaido schools", words = "Dozens hurt by tremor";
    const { settled } = setup({ [quake]: 0, [again]: 10, [other]: 40, [words]: 5 });
    expect(await settled([page("a.example", quake), page("b.example", other), page("c.example", words), page("d.example", again)])).toEqual([[0, 3]]);
  });

  it("isn't told by a shared subject alone, however close the headlines", async () => {
    const drones = "Guerra Rusia Ucrania: Finlandia detecta otra incursión militar cerca frontera", factory = "Guerra Rusia Ucrania: misil balístico destruye fábrica componentes armamento";
    const border = "Finlandia detecta nueva incursión militar rusa cerca de la frontera";
    const { settled } = setup({ [drones]: 0, [factory]: 0, [border]: 0 });
    expect(await settled([page("a.example", drones), page("b.example", factory), page("c.example", border)])).toEqual([[0, 2]]);
  });

  it("isn't stretched by a chain, nor filled by one site or another language", async () => {
    const [a, b, c] = ["Senate passes budget bill", "Budget bill passes Senate vote", "Senate budget bill vote passes narrowly"];
    const { settled } = setup({ [a!]: 0, [b!]: 15, [c!]: 30, "Strompreis Senate budget bill": 0 });
    expect(await settled([page("a.example", a!), page("b.example", b!), page("c.example", c!)])).toEqual([[0, 1]]);
    expect(await settled([page("a.example", a!), page("www.a.example", b!), page("live.a.example", b!), page("d.example", "Strompreis Senate budget bill")])).toEqual([]);
  });

  it("is told across languages by what the headlines name", async () => {
    const angle = (alike: number) => Math.acos(alike) * 180 / Math.PI;
    const syria = "UN peacekeepers killed in Syria", german = "Strompreis UN Syrien";
    const [un, country, person]: Subject[] = [{ item: "Q1065", country: false }, { item: "Q858", country: true }, { item: "Q22686", country: false }];
    const named = (site: string, title: string, about: Subject[]) => ({ ...page(site, title), about });
    const joined = async (alike: number, a: Subject[], b: Subject[]) =>
      (await setup({ [syria]: 0, [german]: angle(alike) }).settled([named("a.example", syria, a), named("b.example", german, b)])).length > 0;
    expect(await joined(0.89, [un!, country!], [country!, un!])).toBe(true);
    expect(await joined(0.89, [country!, { item: "Q801", country: true }], [country!, { item: "Q801", country: true }])).toBe(false);
    expect(await joined(0.91, [person!], [person!, un!])).toBe(false);
    expect(await joined(0.93, [country!], [country!])).toBe(true);
    expect(await joined(0.99, [un!], [person!])).toBe(false);
    expect(await joined(0.99, [], [])).toBe(false);
  });

  it("isn't joined on one subject said twice, a declared language, or a publisher's own translation", async () => {
    const angle = Math.acos(0.89) * 180 / Math.PI;
    const syria = "UN peacekeepers killed in Syria", german = "Strompreis UN Syrien", unclear = "Unklar UN Syrien";
    const [un, person]: Subject[] = [{ item: "Q1065", country: false }, { item: "Q22686", country: false }];
    const stories = (site: string, title: string, about: Subject[], first: Subject[] = about) => setup({ [syria]: 0, [german]: angle, [unclear]: angle })
      .settled([{ ...page("en.example.co.uk", syria), about: first }, { ...page(site, title), about, language: "de" }]);
    expect(await stories("b.example", german, [un!, person!])).toEqual([[0, 1]]);
    expect(await stories("b.example", german, [un!, un!])).toEqual([]);
    expect(await stories("b.example", unclear, [un!, person!])).toEqual([]);
    expect(await stories("de.example.co.uk", german, [un!, person!])).toEqual([]);
    expect(await stories("other.co.uk", german, [un!, person!])).toEqual([[0, 1]]);
  });

  it("isn't split by a page in another language between two that match", async () => {
    const about: Subject[] = [{ item: "Q1", country: false }, { item: "Q2", country: false }];
    const quake = "Earthquake shakes Hokkaido", again = "Hokkaido earthquake injures dozens", german = "Strompreis Hokkaido Beben";
    const { settled } = setup({ [quake]: 0, [german]: 20, [again]: 10 });
    expect(await settled([{ ...page("a.example", quake), about }, { ...page("b.example", german), about }, page("c.example", again)])).toEqual([[0, 2]]);
    expect(await settled([{ ...page("a.example", quake), about }, { ...page("b.example", german), about }, { ...page("c.example", again), about }])).toEqual([[0, 1, 2]]);
  });

  it("answers at once, reads each headline once, and leaves out languages it wasn't tried on", async () => {
    const { story, ask, settled } = setup({ "First headline here": 0, "Second headline here": 0 });
    const pages = [page("a.example", "First headline here"), page("b.example", "Second headline here"), page("c.example", "Nieuws headline here")];
    expect(await story.group(pages)).toEqual({ stories: [], complete: false });
    expect(await settled(pages)).toEqual([[0, 1]]);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith({ texts: ["First headline here", "Second headline here"], about: "event" }, expect.any(Number));
  });

  it("leaves the model alone for a while after an answer it can't use", async () => {
    const { story, ask, logger, later } = setup({}, () => [{ vector: [1, 2] }]);
    const pages = [page("a.example", "First headline here")];
    await story.group(pages);
    await vi.waitFor(() => expect(logger.warn).toHaveBeenCalledTimes(1));
    expect(await story.group(pages)).toEqual({ stories: [], complete: false });
    expect(ask).toHaveBeenCalledTimes(1);
    later(16 * 60 * 1000);
    await story.group(pages);
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
  });

  it("reads a headline without the site's name, and counts names, numbers and abbreviations", () => {
    expect(headlineOf("Flood in  Leeds | BBC News", "bbc.co.uk")).toBe("Flood in Leeds");
    expect(headlineOf("Flood - what we know", "bbc.co.uk")).toBe("Flood - what we know");
    expect([...tellingWords("The UN and 27 EU states met in Genève", "en")]).toEqual(["un", "27", "eu", "states", "genève"]);
    expect([...tellingWords("地震、北海道", "ja")]).toEqual(["地震", "震北", "北海", "海道"]);
  });
});
