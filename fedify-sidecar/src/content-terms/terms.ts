/**
 * The default content terms, exactly as the operator listed them (Dec 21, 2026). Each entry is matched
 * case-insensitively as words in a post's text and as a hashtag; "Gay sex" and "#GaySex" are the same term.
 */
export const DEFAULT_CONTENT_TERMS: readonly string[] = [
  "Gay sex", "#GaySex", "Furry", "#FurrySex", "Girl cock", "#GirlCock", "Girl penis", "#GirlPenis",
  "Girl dick", "#GirlDick", "Mangina", "#Mangina", "bussy", "#bussy", "pussy", "#pussy", "boy pussy",
  "#BoyPussy", "Boi pussy", "#BoiPussy", "Nigger", "#Nigger", "Niggers", "#Niggers", "Niggerz", "#Niggerz",
  "kill yourself", "#KillYourself", "Go Die", "#GoDie", "suck my dick", "#suckmydick", "suck my penis",
  "#suckmypenis", "suck a dick", "#suckadick", "suck a cock", "#suckacock", "cock", "#cock", "eat my ass",
  "#eatmyass", "eat ass", "#eatass", "fem boy", "#femboy", "fem boi", "#femboi", "fem boyz", "#femboyz",
  "fem boys", "#FemBoys", "cum slut", "#CumSlut", "cum", "#cum", "cum stain", "#CumStain", "cumshot",
  "#Cumshot", "cum shot", "creampie", "#creampie", "pegging", "#Pegging", "Gooning", "#Gooning", "Gooner",
  "#Gooner", "lolicon", "#lolicon", "lolli", "#Lolli", "lollicon", "#lollicon", "#shota", "shotacon",
  "#shotacon", "betacuck", "#betacuck", "beta cuck", "cuckcold", "#cuckold", "futa", "#futacon", "incest",
  "#incest", "Bibip", "#Bibip", "sibcest", "#sibcest", "scat", "#scat", "#ScatPorn", "Scat Porn", "Raysist",
  "#Raysist", "Raycist", "#Raycist", "Toddlerfell", "#Toddlerfell", "#ScatSex", "scat sex", "goonerz",
  "#goonerz",
];

/**
 * Terms tied to sexual content involving children. These are always rejected (never report-only), unless
 * content terms are switched off entirely.
 */
export const CHILD_SAFETY_TERM_KEYS: ReadonlySet<string> = new Set([
  "lolicon", "lolli", "lollicon", "shota", "shotacon", "toddlerfell",
]);
