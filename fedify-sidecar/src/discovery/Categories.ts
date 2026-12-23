/**
 * The categories trends and popular posts are sorted into, the same on both
 * networks, so a fediverse topic and an ATProto one stand side by side.
 *
 * Each is the hashtags that say it: those of the onboarding interests
 * (TopicSample) and some that are only useful for sorting. A topic without one
 * of these gets the category of the hashtags people post it with. What can't be
 * told stays without a category rather than in a wrong one.
 */
export const CATEGORY_TAGS = {
  news: `news worldnews breakingnews international politics uspolitics ukpolitics eupolitics policy elections election vote
    breaking nyheter nachrichten politik ukraine gaza israel palestine iran china russia congress senate parliament scotus`,
  sports: `sports sport football soccer baseball basketball nba nbatwitter nbasky nfl nflsky wwe wrestling prowrestling aew
    wnba mlb nhl hockey tennis golf cricket rugby formula1 f1 motogp olympics premierleague epl championsleague worldcup
    ufc mma boxing cfb collegefootball mlsky mlbsky nhlsky f1sky darts bundesliga laliga`,
  entertainment: `film movies tv television cinema filmsky anime manga animesky entertainment celebrity popculture
    movie series netflix disney marvel starwars startrek doctorwho comics comicbooks theatre broadway oscars emmys eurovision`,
  music: `music nowplaying newmusic musician musicsky kpop kpopsky
    metal jazz hiphop rock punk vinyl concert livemusic synth musicproduction grammys bts`,
  gaming: `playstation xbox nintendo nintendoswitch consolegaming pcgaming steamdeck pcgamer
    gaming games videogames gamedev indiedev indiegame indiegames retrogaming steam ttrpg dnd boardgames twitch minecraft`,
  tech: `tech technology programming softwaredevelopment webdev ai artificialintelligence machinelearning llm genai
    apple ios macos iphone ipad opensource foss freesoftware linux oss
    android infosec cybersecurity privacy security python rust javascript typescript golang selfhosted homelab
    homeassistant raspberrypi electronics 3dprinting retrocomputing gnome kde debian ubuntu fedora github`,
  science: `science sciencemastodon physics biology chemistry astronomy climate climatechange climatecrisis climateaction
    sustainability academia academicchatter phdlife research highered
    space nasa spacex eclipse medicine health covid publichealth energy solar environment mathematics math neuroscience`,
  arts: `photography photo photos photographer streetphotography filmphotography books reading literature bookstodon booksky
    amreading design graphicdesign uxdesign typography webdesign art mastoart artsky illustration painting digitalart
    crafts diy knitting crochet sewing woodworking history histodons historysky archaeology
    writing writingcommunity poetry amwriting drawing sketch oc artist blackandwhite bwphotography monochrome landscapephotography
    fanart furryart museum architecture`,
  life: `food cooking recipes foodie baking parenting parents motherhood fatherhood fashion ootd streetwear
    travel travelphotography traveling vacation fitness workout running gym cycling
    mentalhealth mentalhealthawareness selfcare wellbeing beauty makeup skincare
    coffee tea vegan gardening garden home hiking christmas xmas merrychristmas christmaseve newyear newyearseve hanukkah
    halloween thanksgiving easter`,
  nature: `pets catsofmastodon dogsofmastodon wildlife birds nature
    cats cat dogs dog caturday catsky dogsky birding birdphotography naturephotography flowers wildlifephotography fensterfreitag
    silentsunday bloomscrolling mosstodon insects`,
  business: `business finance economics investing startups cars electricvehicles carsofmastodon automotive
    economy stocks stockmarket crypto bitcoin jobs hiring ev evs tesla trains transit publictransport bikes`,
  "social-web": `socialmedia twittermigration bluesky fediverse opensocialweb activitypub atproto mastodon decentralization
    introduction introductions followfriday ff mastodev mastoadmin indieweb pixelfed peertube lemmy blacksky`,
} as const;

export type Category = keyof typeof CATEGORY_TAGS;
export const CATEGORIES = Object.keys(CATEGORY_TAGS) as Category[];

const BY_TAG = new Map<string, Category>(CATEGORIES.flatMap((category) =>
  CATEGORY_TAGS[category].split(/\s+/u).filter(Boolean).map((tag) => [tag, category] as const)));

/** Every hashtag that names a category. */
export const CATEGORIZED_TAGS: readonly string[] = [...BY_TAG.keys()];

export function isCategory(value: unknown): value is Category {
  return typeof value === "string" && Object.hasOwn(CATEGORY_TAGS, value);
}

/** The category most of these hashtags name, weighted; null when none does or two are level. */
export function categoryOf(tags: Iterable<string | readonly [tag: string, weight: number]>): Category | null {
  const scores = new Map<Category, number>();
  for (const entry of tags) {
    const [tag, weight] = typeof entry === "string" ? [entry, 1] as const : entry;
    const category = BY_TAG.get(tag.toLowerCase());
    if (category) scores.set(category, (scores.get(category) ?? 0) + weight);
  }
  const [best, second] = [...scores].sort((a, b) => b[1] - a[1]);
  return best && best[1] > (second?.[1] ?? 0) ? best[0] : null;
}

/** The category a post's words name: at least two different ones, since one word alone is often about something else. */
export function categoryOfText(text: string): Category | null {
  const words = new Map<Category, number>();
  for (const word of new Set(text.toLowerCase().replace(/https?:\/\/\S+/gu, " ").match(/[\p{L}\p{N}]+/gu) ?? [])) {
    const category = BY_TAG.get(word);
    if (category) words.set(category, (words.get(category) ?? 0) + 1);
  }
  const [best, second] = [...words].sort((a, b) => b[1] - a[1]);
  return best && best[1] >= 2 && best[1] > (second?.[1] ?? 0) ? best[0] : null;
}

/** Bluesky's own trend categories to ours; those it doesn't say clearly stay without one. */
const FROM_BLUESKY: Record<string, Category> = {
  news: "news", politics: "news", sports: "sports", "pop-culture": "entertainment", entertainment: "entertainment",
  "video-games": "gaming", gaming: "gaming", tech: "tech", science: "science", business: "business", music: "music",
};

export function categoryFromBluesky(value: unknown): Category | null {
  return typeof value === "string" && Object.hasOwn(FROM_BLUESKY, value) ? FROM_BLUESKY[value]! : null;
}
