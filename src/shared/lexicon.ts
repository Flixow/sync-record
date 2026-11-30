// Small word lists and text helpers shared by clip suggestions, chapters and publishing drafts (English and Polish).
// Everything here is pure; the lists are deliberately short: they only have to be good enough for heuristics.

import { wordKey, type TranscriptWord } from "./transcript.js";

export type Lang = "en" | "pl";

const set = (text: string): Set<string> => new Set(text.split(/\s+/).filter((word) => word !== ""));

/** Words that carry no topic (union of both languages is used for term extraction, so mixed-language talk still works). */
const STOP_EN = set(`
  about above after again against all also although always among and any anyway are aren around because been before being below
  between both but can cannot could couldn did didn does doesn doing don down during each even ever every few for from further
  get gets getting got had hadn has hasn have haven having her here hers herself him himself his how however into its itself
  just let like many may maybe might more most much must myself nor not now off once only other our ours ourselves out over own
  quite really rather said same say she should shouldn since some still such than that the their theirs them themselves then
  there these they this those though through thus too under until upon very was wasn were weren what when where whether which
  while who whom whose why will with won would wouldn yeah yes yep you your yours yourself yourselves one two three going know
  think mean thing things actually kind sort okay right oh well got want need make made take took come came look see seen
  said says told tell sure thanks thank please mhm hmm yes new first second last next good great
  hey hello hi hmm uh um uhm basically literally totally probably definitely stuff guys gonna wanna
`);

const STOP_PL = set(`
  aby ale bardzo bez bo być byli była było były będzie będą bym byś czyli czy coś dla dlatego gdy gdyby gdzie go ich jak jako
  jaki jakie jakiś jeden jego jej jeśli jeżeli jednak jeszcze kiedy każdy która które którzy którego której którym którą który
  mam masz mamy mają mogą może można mnie między nad nam nas nasz nasze nawet nic nie nich nim niż oraz pod ponieważ potem
  przed przez przy sobie tak także takie taki taka tam tego tej ten też tego teraz tutaj tych tylko tym wiec więc wiele wszyscy
  wszystko wszystkie właśnie wtedy zatem również żeby jestem jesteś jesteśmy jest są był była było były będzie będą jeśli
  dobrze okej super trochę natomiast innych inne inny własne każde jakie ktoś nich nimi nami wami one oni ona ono ten ta to
  aha eee yyy no noo nooo nom dobra dobre okey ok wiesz słuchaj słuchajcie znaczy jakby kurde hej cześć siema halo dzięki dziękuję witam witajcie
  mówię mówisz mówi powiedzieć powiem ogólnie generalnie normalnie po prostu właściwie praktycznie troszkę trochę chyba pewnie oczywiście
  tzn itd itp się trzy dwa dwie kilka gdzie wszystkim tego nowy nowe lub albo ani został została zostało zostały pierwszy pierwsza pierwsze
`);

export const STOP_WORDS: ReadonlySet<string> = new Set([...STOP_EN, ...STOP_PL]);

/** Function words that occur in one language only; they decide which language a transcript is in. */
const MARKERS_EN = set("the and of is you that it was for with this have are not they what but his her she from will would there their been which when your about can had were");
const MARKERS_PL = set("nie się że jest na jak ale czy tak już jego jej ten tym przez dla oraz tylko który która które mnie mam być będzie bardzo więc może gdy też po od co do");

/** The language of a text, judged from function words and Polish letters; English when there is nothing to go on. */
export function detectLanguage(words: Pick<TranscriptWord, "t">[]): Lang {
  let en = 0;
  let pl = 0;
  let letters = 0;
  let polishLetters = 0;
  for (const word of words) {
    const key = word.t.toLowerCase().replace(/[^\p{L}]+/gu, "");
    if (key === "") continue;
    if (MARKERS_EN.has(key)) en += 1;
    if (MARKERS_PL.has(key)) pl += 1;
    for (const char of key) {
      letters += 1;
      if ("ąćęłńóśźż".includes(char)) polishLetters += 1;
    }
  }
  if (letters > 0 && polishLetters / letters > 0.015) pl += Math.ceil(words.length * 0.02) + 1;
  return pl > en ? "pl" : "en";
}

/** Words that start a clause which depends on the one before it: a clip starting on one of these begins mid-thought. */
const CONNECTIVES_EN = set("and but so or nor yet because cause cuz then also plus which whereas although though anyway");
const CONNECTIVES_PL = set("i a ale więc wiec bo ponieważ czyli oraz lub albo natomiast jednak zatem dlatego że żeby gdyż choć chociaż");

/**
 * Whether a sentence starting with this word is a continuation. English "I" is a pronoun and never a connective; Polish "i"
 * (and, even when capitalised at the start of a sentence) is.
 */
export function startsWithConnective(firstWord: string, lang: Lang): boolean {
  const key = wordKey(firstWord);
  if (key === "") return false;
  return (lang === "pl" ? CONNECTIVES_PL : CONNECTIVES_EN).has(key);
}

/** Short reactions that say nothing by themselves. */
const BACKCHANNEL = set(`
  yeah yes yep yup no nope right okay ok sure mhm mm hmm hm uh um oh ah wow really true exactly indeed alright cool great nice thanks
  thank you huh aha tak nie jasne okej dobrze właśnie super rozumiem ach och serio dokładnie racja dzięki dziękuję hmm eee
`);

/** A sentence of one word, or of up to three words that are all reactions ("yeah right", "no, no", "tak, jasne"). */
export function isBackchannel(sentenceWords: { t: string }[]): boolean {
  if (sentenceWords.length === 1) return true;
  if (sentenceWords.length > 3) return false;
  return sentenceWords.every((word) => BACKCHANNEL.has(wordKey(word.t)));
}

/**
 * Abbreviations after which a full stop does not end the sentence: titles always, the others only when the next word is
 * not capitalised (so "np. kawa" does not split, "…itd. Potem" does).
 */
export const ABBREVIATION_TITLES: ReadonlySet<string> = set("mr mrs ms dr prof sr jr st vs mgr inż hab ks gen płk kpt ppłk im św");
export const ABBREVIATION_SOFT: ReadonlySet<string> = set(`
  etc inc ltd corp fig approx dept est vol no al np itd itp tzn tzw tj godz ul os pl pt tys mln mld ok ww zob por wg ang łac
  r w ur zm cm km kg mm ml tel
`);

// ---- terms ------------------------------------------------------------------------------------------------------------

/** Lower-case word pieces of a text; apostrophes split ("don't" gives "don" and "t", both short enough to be dropped). */
export function tokenize(text: string): string[] {
  return text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

/** A cheap stem: Polish words keep their first five letters, English words lose common suffixes. */
export function stem(token: string, lang: Lang): string {
  if (lang === "pl") return token.length > 5 ? token.slice(0, 5) : token;
  let word = token;
  if (word.length > 4 && word.endsWith("ies")) word = `${word.slice(0, -3)}y`;
  else if (word.length > 4 && word.endsWith("sses")) word = word.slice(0, -2);
  else if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us") && !word.endsWith("is")) word = word.slice(0, -1);
  if (word.length > 5 && word.endsWith("ing")) word = word.slice(0, -3);
  else if (word.length > 4 && word.endsWith("ed")) word = word.slice(0, -2);
  else if (word.length > 5 && word.endsWith("ly")) word = word.slice(0, -2);
  return word;
}

/** A content term: a stem of a word that is not a stop word, not a number and at least three letters long. */
export function termsOf(text: string, lang: Lang): string[] {
  const out: string[] = [];
  for (const token of tokenize(text)) {
    if (token.length < 3 || /^\p{N}+$/u.test(token) || STOP_WORDS.has(token)) continue;
    out.push(stem(token, lang));
  }
  return out;
}

/** Joins transcript tokens into text: pieces the engine split off ("-Fi", "'s", ",500") are glued to the word before. */
export function joinWords(words: Pick<TranscriptWord, "t">[]): string {
  let out = "";
  for (const word of words) {
    const text = word.t.trim();
    if (text === "") continue;
    const glue = /^[-'’]\p{L}/u.test(text) || /^[.,]\d/.test(text) || /^[,.;:!?)\]]+$/.test(text);
    out += out === "" || glue ? text : ` ${text}`;
  }
  return out;
}

export const capitalize = (text: string): string => (text === "" ? text : text.charAt(0).toUpperCase() + text.slice(1));

/** Cuts text to at most `max` characters at a word boundary, with an ellipsis when something was cut. */
export function trimTo(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  const head = space > max * 0.5 ? cut.slice(0, space) : cut;
  return `${head.replace(/[\s,;:.\-–—]+$/u, "")}…`;
}

// ---- hooks, housekeeping and vague openings (rule signals of the clip scorer) ------------------------------------------------

/** Phrases are lower-case word pieces joined by one space (the shape `tokenize` gives); a phrase matches at word boundaries. */
const phrases = (text: string): string[] => text.split("\n").map((line) => line.trim()).filter((line) => line !== "");

export type HookKind = "number" | "superlative" | "contrast" | "address" | "story";

const NUMBER_WORDS = set("percent procent procenty procentów procenta million millions billion thousand milion milionów miliony miliard miliardów tysiąc tysięcy tysiące");
const SUPERLATIVES_EN = set("best worst biggest greatest smallest fastest slowest hardest easiest cheapest craziest strangest simplest longest shortest richest");
/** Polish superlatives are "naj" plus a stem; these are the common words that only look like one. */
const NOT_SUPERLATIVE_PL = set("najpierw najwyżej najmniej najbliżej");
const CONTRAST_EN = phrases(`
  nobody
  never
  no one
  most people
  everyone thinks
  everybody thinks
  the truth is
  the truth about
  the real reason
  myth
  wrong
  mistake
  secret
  contrary to
`);
const CONTRAST_PL = phrases(`
  nikt
  nigdy
  wbrew
  żaden
  większość ludzi
  wszyscy myślą
  prawda jest
  prawda o
  prawdziwy powód
  mit
  błąd
  sekret
  w rzeczywistości
  tak naprawdę
`);
const ADDRESS_EN = set("you your yours yourself imagine listen");
const ADDRESS_PL = set("ty ciebie tobie twój twoja twoje twoim wy wam wasz posłuchaj słuchaj wyobraź wyobraźcie pomyśl uwaga");
const STORY_EN = phrases(`
  remember
  years ago
  back in
  one day
  once upon
  when i was
  last year
  let me tell you
`);
const STORY_PL = phrases(`
  kiedyś
  pamiętam
  pewnego dnia
  dawno temu
  lat temu
  kiedy byłem
  kiedy byłam
  opowiem
`);

/** How many leading words of a sentence count as its opening for the hook lexicon. */
export const HOOK_WORDS = 14;

const spaced = (tokens: string[]): string => ` ${tokens.join(" ")} `;
const hasPhrase = (padded: string, list: string[]): boolean => list.some((phrase) => padded.includes(` ${phrase} `));

/**
 * The kinds of hook the opening of a sentence has: a number or a percentage, a superlative, a negation or contrast ("nobody",
 * "nigdy", "most people think", "the truth is"), a direct address to the viewer, a story opener ("kiedyś", "I remember"). Only the first
 * 14 words are read. Each kind is listed once, in a fixed order.
 */
export function hookKinds(text: string, lang: Lang): HookKind[] {
  const tokens = tokenize(text).slice(0, HOOK_WORDS);
  const padded = spaced(tokens);
  const kinds: HookKind[] = [];
  if (tokens.some((token) => /\p{N}/u.test(token) || NUMBER_WORDS.has(token)) || text.slice(0, 120).includes("%")) kinds.push("number");
  if (lang === "pl" ? tokens.some((token) => token.length >= 6 && token.startsWith("naj") && !NOT_SUPERLATIVE_PL.has(token)) : tokens.some((token) => SUPERLATIVES_EN.has(token))) kinds.push("superlative");
  if (hasPhrase(padded, lang === "pl" ? CONTRAST_PL : CONTRAST_EN)) kinds.push("contrast");
  if (tokens.some((token) => (lang === "pl" ? ADDRESS_PL : ADDRESS_EN).has(token))) kinds.push("address");
  if (hasPhrase(padded, lang === "pl" ? STORY_PL : STORY_EN)) kinds.push("story");
  return kinds;
}

/** Greetings, sign-offs, sponsor reads and channel housekeeping: they say nothing about the episode (both languages are read, hosts mix them). */
const HOUSEKEEPING = phrases(`
  welcome
  welcome back
  subscribe
  like and subscribe
  thanks for watching
  thank you for watching
  see you next
  hit the bell
  in today s episode
  before we start
  sponsored by
  our sponsor
  hello everyone
  hi everyone
  hey everyone
  my name is
  cześć
  witamy
  witajcie
  witam
  subskrybuj
  zasubskrybuj
  dzięki za oglądanie
  dziękuję za uwagę
  do usłyszenia
  do zobaczenia
  w dzisiejszym odcinku
  zanim zaczniemy
  nasz sponsor
  zostaw łapkę
`);

/** Whether a sentence is a greeting, a sign-off, a sponsor read or channel housekeeping. */
export const isHousekeeping = (text: string): boolean => hasPhrase(spaced(tokenize(text)), HOUSEKEEPING);

const VAGUE_EN = set("this that these those it he she they them him his their");
const VAGUE_PL = set("to on ona ono oni one ten ta te tego tej tym jego jej ich tamto");
/** How many leading words are checked for an unresolved reference. */
export const VAGUE_WORDS = 3;

/**
 * Whether a sentence opens with a pronoun or a demonstrative within its first three words ("That is why…", "On to zrobił"): a viewer who
 * starts here does not know what it points at. A heuristic: "To jest…" and "This is…" are false positives, which is why the clip scorer
 * only takes a small penalty for it.
 */
export function opensVague(text: string, lang: Lang): boolean {
  const list = lang === "pl" ? VAGUE_PL : VAGUE_EN;
  return tokenize(text).slice(0, VAGUE_WORDS).some((token) => list.has(token));
}
