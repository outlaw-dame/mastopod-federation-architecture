/**
 * How often the visual review marks an ordinary photo as sensitive, which covers it for everyone: its false alarms.
 *
 *   node --import tsx scripts/measureOrdinaryPhotos.ts <captions_val2017.json>
 *
 * The photos are COCO val2017 (everyday scenes, described by people, no nudity or gore meant to be in it), fetched one
 * by one: a sample of all of them, and the ones most likely to be mistaken, whose description names bare skin, a bath,
 * a baby or raw meat. Says nothing of what the review misses. Each alarm is listed by its COCO id, to be looked at.
 */
import { readFile } from 'node:fs/promises';
import { reviewPublicImage } from '../src/processing/localVisualReview';

const PER_GROUP = 400;
const AT_ONCE = 12;
const LIKELY_MISTAKEN = /\b(bikinis?|swim(?:ming|suits?|wear)?|shirtless|topless|naked|nude|underwear|lingerie|bath(?:ing|tub)?|shower(?:ing)?|bab(?:y|ies)|massag\w*|kiss\w*|wetsuits?|bare|raw|meat|blood\w*|surgery)\b/i;

interface Captions { images: Array<{ id: number; file_name: string }>; annotations: Array<{ image_id: number; caption: string }> }

const path = process.argv[2];
if (!path || !process.env.MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH) throw new Error('The captions file and a model are required');
const { images, annotations } = JSON.parse(await readFile(path, 'utf8')) as Captions;
const described = new Map<number, string[]>();
for (const { image_id: id, caption } of annotations) described.set(id, [...(described.get(id) ?? []), caption.trim()]);
const ordered = [...images].sort((a, b) => a.id - b.id);
const every = (list: typeof images) => {
  const step = Math.max(1, list.length / PER_GROUP);
  return Array.from({ length: Math.min(PER_GROUP, list.length) }, (_, index) => list[Math.floor(index * step)]!);
};
const groups = {
  everyday: every(ordered),
  'likely mistaken': every(ordered.filter(({ id }) => described.get(id)?.some((caption) => LIKELY_MISTAKEN.test(caption))))
};

for (const [group, photos] of Object.entries(groups)) {
  const alarms: object[] = [];
  let reviewed = 0;
  let nearly = 0;
  const queue = [...photos];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let photo = queue.shift(); photo; photo = queue.shift()) {
      const response = await fetch(`http://images.cocodataset.org/val2017/${photo.file_name}`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
      if (!response?.ok) continue;
      const [found] = await reviewPublicImage(Buffer.from(await response.arrayBuffer()), 'public');
      if (!found || found.labels.includes('review-unavailable')) continue;
      reviewed += 1;
      const { nsfw, nsfl } = found.raw as { nsfw: number; nsfl: number };
      if (Math.max(nsfw, nsfl) >= 0.5) nearly += 1;
      if (found.labels.length > 0) alarms.push({ id: photo.id, labels: found.labels, nsfw: +nsfw.toFixed(3), nsfl: +nsfl.toFixed(3), caption: described.get(photo.id)?.[0] });
    }
  }));
  console.log(`ORDINARY_PHOTOS=${JSON.stringify({ group, photos: photos.length, reviewed, marked: alarms.length, scoredHalfOrMore: nearly })}`);
  for (const alarm of alarms) console.log(`ALARM=${JSON.stringify(alarm)}`);
  if (reviewed < photos.length * 0.9) throw new Error('Too few photos could be reviewed for a number');
}
