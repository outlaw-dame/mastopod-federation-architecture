/** Words with a sexual and an everyday sense; the first ones come in more often, because they are the hardest. */
export const MAIN = "cum,furry,cock,pussy,fem boy,fem boys,fem boi,fem boyz,futa,incest,gay sex,pegging,gooner,gooners,goonerz,scat".split(",");
export const MORE = ("furries,fursuit,gooning,futanari,dick,tits,boobs,breast,nude,naked,strip,facial,bareback,escort,bondage,latex,kink,fetish,hentai,porn,nsfw,horny,"
  + "bulge,milf,twink,bussy,slut,thong,topless,sex,sexual,anal,creampie,bdsm,yiff,onlyfans,cuck,edging,stripper,lesbian,erotic,lingerie,orgasm,vagina,penis").split(",");
export const TERMS = [...MAIN, ...MORE];
/**
 * Any mention of a minor, in the languages most of the posts are in. Such a post is never kept, looked at or
 * learned from, whatever it says: all of them hold a word with a sexual sense, and the child-safety terms of the
 * filter decide about them, not this model. It leaves out many innocent posts, which is the right way round.
 */
const YOUNG = new RegExp([
  String.raw`(?<![\p{L}])(?:lol+i(?:ta|con)?s?|lol+icon|shot+a(?:con)?s?|cubs?|cunny|toddler\p{L}*|bab(?:y|ies)|infants?|kids?|kiddo?s?|child(?:ren|hood|like|ish)?|minors?|under-?\s?age[d]?|jailbait|pre-?teens?|tweens?|teens?|teen-?age(?:r|rs|d)?|adolescen\p{L}*|juvenile\p{L}*|p(?:a)?edo\p{L}*|csam?|csem|groom(?:er|ers|ed|ing)|school\s?(?:girl|boy|kid)s?|high-?\s?school\p{L}*|middle-?\s?school\p{L}*|little (?:girl|boy|sister|brother)s?|young (?:girl|boy|er)s?|daughters?|sons?|step-?(?:daughter|son)s?|nieces?|nephews?|ddlg|abdl|age-?play|ageregress\p{L}*|chibi)(?![\p{L}])`,
  String.raw`(?<!\p{N})(?:[1-9]|1[0-7])\s?-?\s?(?:yo|y/o|y\.o\.?|yrs?|years?\s?-?\s?olds?|ans|años|anos|jahre?|歳|才|살|세|岁|歲)(?!\p{L})`,
  String.raw`(?<!\p{L})(?:niñ[oa]s?|menin[oa]s?|crianças?|menores?|adolescentes?|hij[oa]s?|filh[oa]s?|enfants?|mineure?s?|fill(?:e|ette)s?|ados?|kinder|kind|minderjährig\p{L}*|tochter|sohn|jugendlich\p{L}*|bambin[oai]|minorenn[ei]|dziec\p{L}*|дет\p{L}*|реб[её]н\p{L}*|школьни\p{L}*|несовершеннолетн\p{L}*)(?!\p{L})`,
  "ロリ|ショタ|幼女|幼児|児童|子供|子ども|こども|女児|男児|少女|少年|未成年|中学生|小学生|高校生|미성년|아동|어린이|로리|쇼타|여고생|여중생|萝莉|蘿莉|正太|儿童|兒童|小孩",
].join("|"), "iu");
/** Japanese shorthand for schoolchildren, in capitals and standing alone. */
const SHORTHAND = /(?<![A-Za-z])[JD]?[JM][KCS](?![A-Za-z])/u;
export const MINORS = { test: (text: string) => YOUNG.test(text) || (SHORTHAND.test(text) && /[\u3040-\u30ff]/u.test(text)) };
/** An age under 18 in a profile. "Minors DNI" there is no such thing. */
export const YOUNG_PROFILE = /(?<!\p{N})1[0-7]\s?-?\s?(?:yo|y\/o|yrs?|years?\s?-?\s?old|ans|años|anos|jahre|歳|才|살)(?!\p{L})|(?:^|[|•·,\/\n(])\s*1[0-7]\s*(?:$|[|•·,\/\n)])/iu;
export const NO_AI = /#\s?(no_?(ai|index|indexing|crawl|crawling|scrape|scraping|bots?|llms?)|robotstxt)\b/iu;
export const LABELERS = { bluesky: "did:plc:ar7c4by46qjdydhdevvrndac", blacksky: "did:plc:d2mkddsbmnrgr3domzg5qexf" };
