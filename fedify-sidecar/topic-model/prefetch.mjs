/**
 * Downloads the pinned model into a folder and checks it (used at image build): node prefetch.mjs folder
 * Then has the sidecar's own process sort one text with what is in the folder, as it will when it runs.
 */
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { load } from "./model.mjs";

const folder = process.argv[2];
await load(folder, { download: true });

const child = fork(fileURLToPath(new URL("./worker.mjs", import.meta.url)), [], { env: { PATH: process.env.PATH, HF_CACHE_DIR: folder } });
const answer = await new Promise((resolve, reject) => {
  child.on("message", resolve);
  child.on("exit", (code, signal) => reject(new Error(`The topic model's process ended with ${signal ?? code}`)));
  child.send({ id: 1, texts: ["The goalkeeper saved a penalty in the last minute and we won the match"] });
});
child.disconnect();
if (answer.failed) throw new Error(`The topic model did not answer: ${answer.failed}`);
const [{ category, sure }] = answer.answers;
if (category !== "sports") throw new Error(`The topic model put a football match under ${category}`);
console.log(`Topic model ready: ${category}, ${sure.toFixed(2)}, ${answer.memoryMb} MB`);
