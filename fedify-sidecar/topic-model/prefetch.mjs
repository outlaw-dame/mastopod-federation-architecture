/** Downloads the pinned model into a folder, checks it, and sorts one text with it (used at image build): node prefetch.mjs folder */
import { classifier } from "./classifier.mjs";
import { load } from "./model.mjs";

const embed = await load(process.argv[2], { download: true });
const { category, sure } = classifier()(await embed("The goalkeeper saved a penalty in the last minute and we won the match"));
if (category !== "sports") throw new Error(`The topic model put a football match under ${category}`);
console.log(`Topic model ready: ${category}, ${sure.toFixed(2)}`);
