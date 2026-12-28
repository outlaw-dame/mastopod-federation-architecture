/** What the labelers' labels other than adult content come to, for the kinds that a post's words can show. */
export const KIND_OF: Record<string, string> = {
  intolerant: "hate", "antiblack-harassment": "hate", misogynoir: "hate", "white-supremacy": "hate", ableism: "hate", fatphobia: "hate",
  threat: "threat", violence: "threat", "self-harm": "self-harm", rude: "rude",
};
/** People talking about who they or others are: where a filter for hate makes its worst mistakes. */
export const TALK = /(?<!\p{L})(?:black (?:people|women|men|folks|history|joy|girls?|boys?)|blackness|african.american|trans(?:gender)? ?(?:people|women|men|rights|joy)?|non-?binary|queer|gay|lesbian|bisexual|lgbtq?\+?|jewish|jews|muslims?|islam|hijab|immigrants?|refugees?|latin[ao]s?|asians?|indigenous|native americans?|disabled|disability|autis(?:m|tic)|adhd|wheelchair|fat (?:people|women|liberation)|racis[mt]|antisemiti\p{L}*|misogyn\p{L}*|transphobi\p{L}*|homophobi\p{L}*)(?!\p{L})/iu;
/** Strong words that friends, fans and jokes use too, and words of African American English. */
export const STRONG = /(?<!\p{L})(?:nigg(?:a|as|az)|bitch(?:es|in)?|fag(?:s|got|gots)?|dykes?|trann(?:y|ies)|hoes?|crackers?|cunts?|assholes?|dumbass|idiots?|morons?|stupid|stfu|gtfo|fuck (?:you|off|him|her|them)|kill (?:me|him|her|them|it)|i(?:'| a)?m dead|die|dying|murder(?:ed)?|suicid\p{L}*|kms|finna|ion (?:know|care|want|like)|chile|ain'?t|y'?all)(?!\p{L})/iu;
