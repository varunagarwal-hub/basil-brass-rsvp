// Deterministic keyword classifier. This is the permanent fallback behind Gemini and the
// classifier used whenever the LLM is unavailable. Phrase-level patterns with word
// boundaries; never substring matches.
//
// Precedence: OPT_OUT > DECLINED > hedge (UNCLEAR) > ATTENDING > UNCLEAR.
import { MAX_PLUS_ONES } from "../config";
import type { Classification, DietaryCounts, DietaryTag } from "./types";

// ---------------------------------------------------------------------------
// Reply cleaning

/** Strip quoted history, forwarded headers and signatures; keep only what the guest wrote. */
export function stripQuoted(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const t = line.trim();
    if (/^>/.test(t)) break; // quoted block
    // Gmail/Apple attribution, which Gmail often wraps over 2–3 lines:
    // "On Tue, 1 Dec 2026, 2:48 pm Basil & Brass Events, <" / "rsvp@gmail.com> wrote:"
    const joined = [t, lines[i + 1]?.trim() ?? "", lines[i + 2]?.trim() ?? ""].join(" ");
    if (/^On\b.{0,240}?\bwrote:?(\s|$)/i.test(joined) && /^On\s+\S/i.test(t)) break;
    if (/^(Le|Am|El|Il)\b.{0,240}?\b(a écrit|schrieb|escribió|ha scritto)\s*:/i.test(joined)) break;
    if (/^-{2,}\s*(Original|Forwarded) Message\s*-{2,}/i.test(t)) break;
    if (/^_{5,}$/.test(t)) break; // Outlook separator
    if (/^From:\s.+/i.test(t) && kept.length > 0) break; // Outlook header block
    if (/^--\s?$/.test(line)) break; // RFC 3676 signature delimiter
    if (/^Sent from my\b/i.test(t)) break;
    if (/^Get Outlook for\b/i.test(t)) break;
    kept.push(line);
  }
  return kept.join("\n").trim();
}

export function normalise(text: string): string {
  return stripQuoted(text)
    .toLowerCase()
    .replace(/[‘’ʼ`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------------------------------------------------------------------------
// Intent patterns

const OPT_OUT: RegExp[] = [
  /\bunsubscribe\b/,
  /\bstop (emailing|mailing|messaging|sending|contacting|writing)\b/,
  /\bleave me alone\b/,
  /\bremove me\b/,
  /\btake me off\b/,
  /\b(don't|do not|dont) (contact|email|e-mail|mail|message|write to) me\b/,
  /\b(don't|do not|dont) (contact|email|e-mail|mail|message)\b/,
  /\bno more (emails|mails|messages|reminders)\b/,
  /\bopt(ing)? out\b/,
  /^(please )?stop( please)?[.! ]*$/, // the whole message is "STOP"
  /^stop\b[.!,]/, // "STOP. ..." as the opening word
  /\bmat (bhejo|bhejiye|karo email)\b/,
];

const DECLINED: RegExp[] = [
  /\b(can't|cannot|can not|cant|won't|wont|will not|unable to|not able to) (make it|attend|come|join|be there|go)\b/,
  /\b(won't|wont|will not|wouldn't) be able to\b/,
  /\bnot (be )?(coming|attending|joining)\b/,
  /\b(won't|wont|will not) be (coming|attending|joining|there)\b/,
  /\b(have|has|need|got) to (decline|skip|miss|pass)\b/,
  /\b(must|will|i'll|i will|regretfully|politely|respectfully) decline\b/,
  /\bdecline\b.*\b(invitation|invite)\b/,
  /\b(i|we) regret\b/,
  /\bregret(fully)? (to|that|we|i)\b/,
  /\bwith regret\b/,
  /\bcount me out\b/,
  /\b(i'll|i will|i'm going to|will have to) (pass|sit this one out|skip)\b/,
  /\bnot attending\b/,
  /\bunfortunately\b.{0,40}\b(can't|cannot|won't|not|unable|busy|away|out of town|travell?ing)\b/,
  /\b(sorry|apologies)\b.{0,40}\b(can't|cannot|won't|unable|not)\b.{0,20}\b(make|come|attend|join|be there)\b/,
  /^(no|nope|nah)( thanks?| thank you| sorry)?\s*([.!,]|$)/,
  /\bnahi?n? (aa|aa paunga|aa paungi|aa paayenge|aa payenge|aa sakta|aa sakti|aa sakenge|aa raha|aa rahi|aa rahe|aaunga|aaungi|aayenge|aa skta)\b/,
  /\b(nahi|nahin) (ho payega|ho paayega|ho sakega)\b/,
  /\bnahi aa\b/,
];

/** Hedges make an otherwise-positive reply unclear. */
const HEDGE: RegExp[] = [
  /\bmaybe\b/,
  /\bmay ?be\b/,
  /\bperhaps\b/,
  /\bpossibly\b/,
  /\bprobably\b/,
  /\bmight\b/,
  /\bnot (sure|certain|confirmed)\b/,
  /\bunsure\b/,
  /\btentative(ly)?\b/,
  /\blet me (check|see|confirm|get back|think)\b/,
  /\b(will|i'll|let me) try\b/,
  /\b(will|i'll|let me|we'll) see\b(?! you)/,
  /\b(can't|cannot|can not) (confirm|commit|say)\b/,
  /\btry(ing)? to (make it|come|attend|be there|join)\b/,
  /\bget back to you\b/,
  /\bdepends\b/,
  /\bcheck(ing)? (my|the) (calendar|schedule|diary)\b/,
  /\bnot yet (sure|decided|confirmed)\b/,
  /\b(tbc|tbd)\b/,
  /\bshayad\b/,
  /\bdekh(ta|ti|te)? (hoon|hun|hu|lunga|lungi)\b/,
  /\bpakka nahi\b/,
  /\bbata(unga|ungi|enge|ta hoon)\b/,
];

/** Hedges about details (lateness, who comes along) rather than about attending. */
const BENIGN_HEDGE: RegExp[] = [
  /\b(maybe|might|may|probably|possibly) (be |run |arrive |come )?(a (bit|little) )?late\b/,
  /\b(maybe|might|probably|possibly|perhaps) (bring|be bringing|come with|join with)\b/,
  /\b(will|i'll) try (to|and) (bring|be on time|come early|arrive early|be early)\b/,
  /\b(maybe|might|probably) (leave|have to leave) early\b/,
];

const ATTENDING: RegExp[] = [
  /\bcount (me|us) in\b/,
  /\b(i'll|i will|we'll|we will|ill) be there\b/,
  /\b(will|shall|would love to|happy to|glad to|delighted to) (attend|join|come)\b/,
  /\b(i'm|i am|im|we're|we are) in\s*([.!,]|$)/,
  /\b(i'm|i am|im|we're|we are) in (too|as well)\b/,
  /\b(i'm|i am|im|we're|we are) (definitely |surely |totally )?(coming|attending|joining)\b/,
  /\b(i'd|i would|we'd|we would) love to (come|attend|join|be there)\b/,
  /\b(i|we) (hereby )?confirm\b/,
  /^confirm(ed|ing)?\b/,
  /\b(confirming|confirmed)\b/,
  /\battending\b/,
  /\bsee you (there|then|soon|on)\b/,
  /\bwouldn't miss it\b/,
  /\blooking forward\b/,
  /\baccept(ed|ing)?\b/,
  /\bdefinitely\b/,
  /\babsolutely\b/,
  /\bof course\b/,
  /\bsure\b/,
  /\b(yes|yep|yeah|yup|ya|yea)\b/,
  /^(ok|okay|done|great|sounds good|works for me)\b/,
  /\b(will|i'll) come\b/,
  // A party size implies attendance: "we'll be 3", "2 of us", "table for 4".
  /\b(we'll|we will|we're|we are) be (\d{1,2}|two|three|four|five|six|seven|eight)\b/,
  /\b(\d{1,2}|two|three|four|five|six|seven|eight) of us\b/,
  /\b(table|party|seats?) (for|of) (\d{1,2}|two|three|four|five|six)\b/,
  /\bcoming\b/,
  /\brsvp yes\b/,
  // Hinglish
  /\b(haan|haanji|han|ha ji|haan ji|ji haan)\b/,
  /\baa (raha|rahi|rahe) (hoon|hun|hu|hain|hai|hai na)\b/,
  /\baa (raha|rahi|rahe)\b/,
  /\b(aaunga|aaungi|aayenge|aaenge|aaoonga)\b/,
  /\bzaroor\b/,
  /\bpakka\b/,
];

function any(res: RegExp[], text: string): RegExp | undefined {
  return res.find((r) => r.test(text));
}

/** The words a pattern actually matched, for a human-readable reason. */
function hit(re: RegExp, text: string): string {
  return (text.match(re)?.[0] ?? re.source).trim();
}

// ---------------------------------------------------------------------------
// Numbers

const WORD_NUM: Record<string, number> = {
  zero: 0, one: 1, a: 1, an: 1, single: 1, two: 2, couple: 2, three: 3, four: 4, five: 5,
  six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  ek: 1, do: 2, teen: 3, char: 4, chaar: 4, paanch: 5,
};
const NUM = "(\\d{1,2}|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|couple|ek|teen|chaar|paanch)";

function toNum(s: string): number {
  if (/^\d+$/.test(s)) return Number(s);
  return WORD_NUM[s] ?? NaN;
}

const clampPlus = (n: number) => Math.max(0, Math.min(MAX_PLUS_ONES, Math.round(n)));

// ---------------------------------------------------------------------------
// Plus-ones

const RELATIONS =
  "(wife|husband|partner|spouse|guest|colleague|friend|fianc[eé]e?|girlfriend|boyfriend|son|daughter|mother|mom|mum|father|dad|brother|sister|plus[- ]one|\\+1|biwi|patni|pati|dost|beta|beti|mummy|papa|bhai|behen|plus one)";
const GROUP_NOUNS = "(kids|children|child|friends|guests|colleagues|people|others|family members|members|sons|daughters|plus[- ]ones)";

/**
 * Returns null when the reply says nothing about companions.
 * Order: explicit "alone" → party size → explicit "+N" → additive companions.
 */
export function extractPlusOnes(t: string): number | null {
  if (/\b(not bringing|won't bring|wont bring|will not bring|no plus[- ]?ones?|no guests?|nobody else|no one else|without (a )?(guest|plus[- ]?one|anyone))\b/.test(t)) return 0;
  if (/\b(alone|solo|by myself|on my own|akela|akeli)\b/.test(t)) return 0;
  if (/\b(just|only) me\b(?!\s*(and|&|\+|with|plus))/.test(t)) return 0;

  // Party size: "2 of us", "we'll be 3", "party of 4", "table for 2", "both of us".
  let m = t.match(new RegExp(`\\b(?:the )?${NUM} of us\\b`));
  if (m) return clampPlus(toNum(m[1]) - 1);
  m = t.match(new RegExp(`\\bwe(?:'ll| will|'re| are)? (?:be )?${NUM}(?: (?:of us|people|persons|pax|guests|adults))?\\b`));
  if (m && !/\b(we'll|we will|we're|we are) be (there|in|coming|attending)\b/.test(m[0])) {
    const n = toNum(m[1]);
    if (Number.isFinite(n) && n >= 1) return clampPlus(n - 1);
  }
  m = t.match(new RegExp(`\\b(?:party|table|group|booking|reservation|seats?|places?) (?:of|for) ${NUM}\\b`));
  if (m) return clampPlus(toNum(m[1]) - 1);
  m = t.match(new RegExp(`\\b${NUM} (?:seats|places|pax|people|persons|adults) (?:please|for us|total|in total)?`));
  if (m && /\b(seats|places|pax)\b/.test(m[0])) return clampPlus(toNum(m[1]) - 1);
  if (/\b(both of us|the two of us|us two|hum dono|dono aayenge)\b/.test(t)) return 1;
  m = t.match(/\bhum (do|teen|chaar|char|paanch|\d{1,2})\b/);
  if (m) return clampPlus(toNum(m[1]) - 1);

  // Explicit "+N" / "plus N".
  m = t.match(/(?:^|[\s,(])\+\s?(\d{1,2})\b/);
  if (m) return clampPlus(Number(m[1]));
  m = t.match(new RegExp(`\\bplus ${NUM}(?! (?:am|pm))\\b`));
  if (m && !/\bplus one\b/.test(m[0])) return clampPlus(toNum(m[1]));

  // Additive companions: "my wife and 2 kids" = 3.
  let total = 0;
  let found = false;
  const numbered = new RegExp(`\\b${NUM} (?:more )?${GROUP_NOUNS}\\b`, "g");
  for (const g of t.matchAll(numbered)) {
    const n = toNum(g[1]);
    if (Number.isFinite(n)) {
      total += n;
      found = true;
    }
  }
  const tNoNumbered = t.replace(numbered, " ");
  const rel = new RegExp(`\\b(?:my|with|bring(?:ing)?|and|plus|along with|saath|meri|mere|apni|apne|a)\\s+(?:my\\s+|a\\s+)?${RELATIONS}\\b`, "g");
  const relCount = [...tNoNumbered.matchAll(rel)].length;
  if (relCount > 0) {
    total += relCount;
    found = true;
  }
  const keSaath = new RegExp(`\\b${RELATIONS} (?:ke|ki) saath\\b`, "g");
  const saathCount = [...tNoNumbered.replace(rel, " ").matchAll(keSaath)].length;
  if (saathCount > 0) {
    total += saathCount;
    found = true;
  }
  if (!found && /\bplus[- ]one\b|(?:^|\s)\+1\b/.test(t)) return 1;
  if (!found && new RegExp(`\\b(bringing|bring|with|and) (a |one )?${RELATIONS}\\b`).test(t)) return 1;
  return found ? clampPlus(total) : null;
}

// ---------------------------------------------------------------------------
// Dietary

const DIET: { tag: DietaryTag; re: RegExp }[] = [
  { tag: "VEGAN", re: /\b(vegan|plant[- ]based)\b/g },
  { tag: "JAIN", re: /\b(jain|no onion,? (or |and )?garlic|without onion,? (or |and )?garlic)\b/g },
  { tag: "VEGETARIAN", re: /(?<!non[- ]?)\b(veg|vegetarian|veggie|veggies|vegetarians|shakahari|no meat|pure veg)\b/g },
  { tag: "GLUTEN_FREE", re: /\b(gluten[- ]?free|no gluten|coeliac|celiac|gluten intoleran(t|ce)|gluten allergy)\b/g },
  { tag: "NUT_ALLERGY", re: /\b(nut[- ]?allerg(y|ic)|nut[- ]free|no nuts?|no peanuts?|allergic to (pea)?nuts|(pea|tree )?nut allerg(y|ies|ic)|peanut allerg(y|ic)|allergic to tree nuts)\b/g },
  { tag: "DAIRY_FREE", re: /\b(dairy[- ]?free|no dairy|lactose[- ]?(intolerant|intolerance|free)|non[- ]dairy|allergic to (milk|dairy))\b/g },
  { tag: "HALAL", re: /\bhalal\b/g },
  { tag: "KOSHER", re: /\bkosher\b/g },
  {
    tag: "OTHER",
    re: /\b(no (pork|beef|seafood|shellfish|fish|eggs?|mushrooms?|alcohol|sugar|red meat|chicken)|(shellfish|egg|seafood|fish|soy|sesame|mushroom|prawn|shrimp) allerg(y|ic)|allergic to (shellfish|eggs?|seafood|fish|soy|sesame|prawns?|shrimp)|diabetic|eggetarian|pescatarian|keto)\b/g,
  },
];

const NONE_DIET = /\b(no (dietary|diet|food) (requirements?|restrictions?|preferences?|needs?)|no restrictions|eat(s)? (anything|everything)|non[- ]?veg(etarian)?( is fine| for (me|us|both))?|nothing special|no allergies|no preference)\b/;

/**
 * Returns counts per canonical tag. Counts are per person when the reply says so
 * ("both veg", "2 vegan", "all of us vegetarian"); otherwise 1 per mention.
 * Counts are capped at the party size. null = nothing said about food.
 */
export function extractDietary(t: string, partySize: number): { counts: DietaryCounts | null; raw: string | null } {
  const counts: DietaryCounts = {};
  const raws: string[] = [];
  let claimed = t;
  for (const { tag, re } of DIET) {
    re.lastIndex = 0;
    for (const m of claimed.matchAll(re)) {
      const start = m.index ?? 0;
      const before = claimed.slice(Math.max(0, start - 30), start);
      let n = 1;
      const numBefore = before.match(new RegExp(`\\b${NUM}\\s*(?:x\\s*)?(?:of (?:us|them) (?:are |is )?)?(?:are |is )?$`));
      if (numBefore && Number.isFinite(toNum(numBefore[1]))) n = toNum(numBefore[1]);
      else if (/\b(both|both of us|both are|all|all of us|we are all|we're all|everyone|the two of us|dono|sab)\s*(are |is )?$/.test(before)) n = partySize;
      else if (/\b(we are|we're|we both|we all|both|dono)\b/.test(before) || /\b(we|us) (are|both)\b/.test(before)) n = partySize;
      n = Math.max(1, Math.min(partySize, n));
      counts[tag] = Math.min(partySize, (counts[tag] ?? 0) + n);
      raws.push(m[0]);
    }
    // Prevent "vegan" from also counting as "veg", "no onion garlic" as anything else.
    claimed = claimed.replace(re, (s) => " ".repeat(s.length));
  }
  if (raws.length > 0) return { counts, raw: raws.join(", ") };
  if (NONE_DIET.test(t)) return { counts: {}, raw: null };
  return { counts: null, raw: null };
}

// ---------------------------------------------------------------------------
// Main

export function classifyFallback(text: string): Classification {
  const t = normalise(text);
  if (!t) {
    return { intent: "UNCLEAR", plus_ones: null, dietary: null, dietary_raw: null, confidence: 0.2, source: "fallback", reason: "empty reply" };
  }

  const opt = any(OPT_OUT, t);
  if (opt) return { intent: "OPT_OUT", plus_ones: null, dietary: null, dietary_raw: null, confidence: 0.95, source: "fallback", reason: `opt-out phrase "${hit(opt, t)}"` };

  const dec = any(DECLINED, t);
  if (dec) return { intent: "DECLINED", plus_ones: null, dietary: null, dietary_raw: null, confidence: 0.9, source: "fallback", reason: `decline phrase "${hit(dec, t)}"` };

  const att = any(ATTENDING, t);
  const benignStripped = BENIGN_HEDGE.reduce((s, r) => s.replace(new RegExp(r.source, "g"), " "), t);
  const hedge = any(HEDGE, benignStripped);
  if (hedge) {
    return { intent: "UNCLEAR", plus_ones: null, dietary: null, dietary_raw: null, confidence: 0.85, source: "fallback", reason: `hedge "${hit(hedge, benignStripped)}"${att ? ` outranks "${hit(att, t)}"` : ""}` };
  }

  if (att) {
    const plus = extractPlusOnes(t);
    const party = 1 + (plus ?? 0);
    const diet = extractDietary(t, party);
    // "both veg" with no other companion info implies a party of two.
    let plus_ones = plus;
    if (plus_ones === null && /\bboth\b/.test(t)) plus_ones = 1;
    const finalParty = 1 + (plus_ones ?? 0);
    const finalDiet = finalParty !== party ? extractDietary(t, finalParty) : diet;
    return {
      intent: "ATTENDING",
      plus_ones,
      dietary: finalDiet.counts,
      dietary_raw: finalDiet.raw,
      confidence: 0.85,
      source: "fallback",
      reason: `attend phrase "${hit(att, t)}"`,
    };
  }

  return { intent: "UNCLEAR", plus_ones: null, dietary: null, dietary_raw: null, confidence: 0.3, source: "fallback", reason: "no recognised phrase" };
}
