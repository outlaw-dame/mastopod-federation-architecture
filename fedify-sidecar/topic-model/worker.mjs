/**
 * The process the sidecar starts (src/discovery/TopicModel.ts): answers
 * { id, texts } with { id, answers, cpuMs, memoryMb }, one text at a time, and
 * { id, texts: [words], picture } the same way (picture: the file, in base64), and
 * { id, texts, about: "sense" } with whether each text is sexual, and
 * { id, texts, about: "harm" } with whether each looks harmful, and
 * { id, texts, about: "event" } with each headline's vector, to compare with others.
 * { id, texts, about: "meaning" } with each post's vector and category.
 * It ends with the sidecar, or when the sidecar has no more posts for a while,
 * which gives its memory back.
 */
import { readFileSync } from "node:fs";
import { setPriority } from "node:os";
import { classifier, suspicion } from "./classifier.mjs";
import { load, pixels } from "./model.mjs";

try { setPriority(10); } catch { /* It only runs less politely. */ }
process.on("disconnect", () => process.exit(0));

const pictures = process.env.TOPIC_PICTURES === "true";
const classify = classifier();
/** A picture changes what the vector looks like, so posts read with theirs have a classifier of their own. */
const classifyPicture = pictures ? classifier(JSON.parse(readFileSync(new URL("./picture-classifier.json", import.meta.url), "utf8"))) : null;
const sense = JSON.parse(readFileSync(new URL("./sense-classifier.json", import.meta.url), "utf8"));
const classifySense = classifier(sense);
function isSexual(vector) {
  const length = Math.hypot(...vector);
  const { category, sure } = classifySense(vector.map((value) => value / length));
  const chance = category === "sexual" ? sure : 1 - sure;
  return { sexual: chance >= sense.cut, chance };
}
const read = { sense: isSexual, harm: suspicion() };
const ready = load(process.env.HF_CACHE_DIR, { pictures });
ready.catch((error) => {
  process.send({ failed: String(error?.message ?? error).slice(0, 300) }, () => process.exit(1));
});

let turn = Promise.resolve();
process.on("message", ({ id, texts, picture, about }) => {
  turn = turn.then(async () => {
    const embed = await ready;
    const cpu = process.cpuUsage();
    const answers = [];
    if (picture) {
      // A file that can't be read says nothing about its post, and is no fault of the model's.
      const image = await pixels(Buffer.from(picture, "base64")).catch(() => null);
      answers.push(image ? classifyPicture(await embed(texts[0], image)) : null);
    } else {
      for (const text of texts) {
        if (about === "event") answers.push({ vector: Array.from(await embed(text, null, "clustering")) });
        else if (about === "meaning") {
          const vector = await embed(text);
          answers.push({ vector: Array.from(vector), ...classify(vector) });
        } else answers.push((read[about] ?? classify)(await embed(text)));
      }
    }
    const { user, system } = process.cpuUsage(cpu);
    process.send({ id, answers, cpuMs: Math.round((user + system) / 1000), memoryMb: Math.round(process.memoryUsage().rss / 1048576) });
  }).catch((error) => { process.send({ id, failed: String(error?.message ?? error).slice(0, 300) }); });
});
