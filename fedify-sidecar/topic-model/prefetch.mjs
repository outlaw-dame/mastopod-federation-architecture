/**
 * Downloads the pinned model into a folder and checks it (used at image build): node prefetch.mjs folder
 * Then has the sidecar's own process sort a text and a picture with what is in the folder, as it will when it runs.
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
const grey = await sharp({ create: { width: 320, height: 240, channels: 3, background: "grey" } }).jpeg().toBuffer();
const seen = await ask({ id: 2, texts: [""], picture: grey.toString("base64") });
if (!seen.answers[0]?.category) throw new Error("The topic model could not read a picture");
child.disconnect();
console.log(`Topic model ready: ${category}, ${sure.toFixed(2)}, ${seen.memoryMb} MB, a picture in ${seen.cpuMs} CPU ms`);
