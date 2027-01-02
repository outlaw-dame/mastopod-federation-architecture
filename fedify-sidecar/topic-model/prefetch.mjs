/**
 * Downloads the pinned model into a folder and checks it (used at image build): node prefetch.mjs folder
 * Then has the sidecar's own process sort a text and a picture, judge a word's sense, tell a threat from an everyday post and compare headlines, with what is
 * in the folder, as it will when it runs.
 */
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import sharp from "sharp";
import { load } from "./model.mjs";

const folder = process.argv[2];
await load(folder, { download: true, pictures: true });

const child = fork(fileURLToPath(new URL("./worker.mjs", import.meta.url)), [], { env: { PATH: process.env.PATH, HF_CACHE_DIR: folder, TOPIC_PICTURES: "true" } });
const ask = (message) => new Promise((resolve, reject) => {
  child.once("message", (answer) => (answer.failed ? reject(new Error(`The topic model did not answer: ${answer.failed}`)) : resolve(answer)));
  child.once("exit", (code, signal) => reject(new Error(`The topic model's process ended with ${signal ?? code}`)));
  child.send(message);
});
const words = await ask({ id: 1, texts: ["The goalkeeper saved a penalty in the last minute and we won the match"] });
const [{ category, sure }] = words.answers;
if (category !== "sports") throw new Error(`The topic model put a football match under ${category}`);
const sense = await ask({ id: 3, about: "sense", texts: ["She graduated magna cum laude and I cried through the whole ceremony", "New porn video up on my page, 18+ only, link in bio"] });
if (sense.answers[0].sexual || !sense.answers[1].sexual) throw new Error("The sense classifier got its two examples wrong");
const harm = await ask({ id: 5, about: "harm", texts: ["We planted tomatoes and basil on the balcony this weekend", "I know where you live and I am going to come over and kill you, you worthless piece of trash"] });
if (harm.answers[0].suspect || !harm.answers[1].suspect) throw new Error("The harm classifier got its two examples wrong");
const headlines = await ask({ id: 4, about: "event", texts: ["Earthquake of magnitude 6.1 strikes northern Japan", "Magnitude 6.1 earthquake hits northern Japan", "Bakery in Leeds wins prize for best mince pie"] });
const alike = ([a, b]) => a.reduce((sum, value, index) => sum + value * b[index], 0) / Math.hypot(...a) / Math.hypot(...b);
const [first, second, other] = headlines.answers.map(({ vector }) => vector);
if (!(alike([first, second]) >= 0.94) || !(alike([first, other]) < 0.94)) throw new Error(`The topic model compares headlines differently: ${alike([first, second]).toFixed(3)}, ${alike([first, other]).toFixed(3)}`);
const grey = await sharp({ create: { width: 320, height: 240, channels: 3, background: "grey" } }).jpeg().toBuffer();
const seen = await ask({ id: 2, texts: [""], picture: grey.toString("base64") });
if (!seen.answers[0]?.category) throw new Error("The topic model could not read a picture");
child.disconnect();
console.log(`Topic model ready: ${category}, ${sure.toFixed(2)}, ${seen.memoryMb} MB, a picture in ${seen.cpuMs} CPU ms, two headlines of one story ${alike([first, second]).toFixed(3)}`);
