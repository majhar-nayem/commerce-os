// The redactor (SUP-3, INV-SUP-4): removes card numbers and secrets from everything people write, before it
// is stored, sent or shown. Support never needs a card number, and one that is never stored keeps support out
// of PCI scope.
//
// A card number is found by its digits, however they are written: spaced, dashed, split over lines or quoted
// reply lines, in full-width or other scripts' digits, or with invisible characters in between.
//
//   13 to 19 digits in all             redacted when they start like a card (3 to 6) and pass the Luhn check
//   more (a number and its expiry)     every stretch with a known brand's prefix and length that passes it
//   groups with words in between       the same, when the text also speaks of a card
//
// An order or tracking number of that shape passes Luhn one time in ten and is then removed too: losing it
// costs a question, and storing a card number costs far more. The same goes for a long list of prices with
// nothing but line breaks between them.

/** Stored with every message; raise it with every change to the rules, so a later scan knows what to redo. */
export const REDACTOR_VERSION = "redactor-1.0";
export const CARD_MARK = "[card number removed]";
export const SECRET_MARK = "[secret removed]";

export interface Redacted {
  text: string;
  /** How many places were removed. */
  count: number;
}

/**
 * What may stand between two digits of one number: white space, quote marks and characters nobody sees, in
 * long stretches (a reply quoted many times), and up to 12 marks of punctuation among them. The two classes
 * share no character, so the pattern has one way to match and stays linear.
 */
const BLANK = String.raw`[\s>\p{Cc}\p{Cf}\u034f\u115f\u1160\u17b4\u17b5\u2800\u3164\ufe00-\ufe0f\uffa0]{0,80}`;
const MARK = String.raw`[.,\-_/\\|*:;()\[\]{}<\x60+'"·•=#~\u3001\u3002\uff01-\uff0f\uff1a-\uff20\u2010-\u2027\u2030-\u205e\u2212]`;
const GAP = `${BLANK}(?:${MARK}${BLANK}){0,12}`;
const RUN = new RegExp(String.raw`\p{Nd}(?:${GAP}\p{Nd})*`, "gu");
const IS_DIGIT = /\p{Nd}/u;
const isDigit = (codePoint: number) => IS_DIGIT.test(String.fromCodePoint(codePoint));

/** The value of a decimal digit in any script: Unicode keeps them in blocks of ten that start at zero. */
function digitValue(ch: string): string {
  if (ch >= "0" && ch <= "9") {
    return ch;
  }
  const at = ch.codePointAt(0) ?? 0;
  let start = at;
  while (isDigit(start - 1)) {
    start -= 1; // blocks that touch (the mathematical digits) are counted from the first one's zero
  }
  return String((at - start) % 10);
}

export function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d = d > 4 ? d * 2 - 9 : d * 2;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/** Lengths of the card brands in use, by prefix: what a stretch of a longer run is held against. */
function brandLengths(d: string): readonly number[] {
  const n = (k: number) => Number(d.slice(0, k));
  const within = (k: number, from: number, to: number) => n(k) >= from && n(k) <= to;
  if (d.startsWith("4")) {
    return [13, 16, 19];
  }
  if (within(2, 51, 55) || within(4, 2221, 2720)) {
    return [16];
  }
  if (n(2) === 34 || n(2) === 37) {
    return [15];
  }
  if (n(2) === 36 || n(2) === 38 || n(2) === 39 || within(3, 300, 305)) {
    return [14, 16, 19];
  }
  if (within(4, 3528, 3589) || within(4, 2200, 2204) || [60, 62, 64, 65, 81, 82].includes(n(2)) || n(3) === 508 || n(4) === 9792) {
    return [16, 17, 18, 19];
  }
  if (n(2) === 50 || within(2, 56, 58) || n(2) === 63 || n(2) === 67) {
    return [13, 14, 15, 16, 17, 18, 19];
  }
  return [];
}

/** The stretches [from, to) of a digit string that are card numbers. */
function cardsIn(digits: string): [number, number][] {
  if (/^[3-6][0-9]{12,18}$/.test(digits) && luhn(digits)) {
    return [[0, digits.length]];
  }
  const found: [number, number][] = [];
  for (let i = 0; i + 13 <= digits.length; ) {
    const rest = digits.slice(i, i + 19);
    // The longest that fits, so the tail of a 19-digit number is not left behind.
    const len = [...brandLengths(rest)].reverse().find((l) => rest.length >= l && luhn(rest.slice(0, l)));
    if (len === undefined) {
      i += 1;
      continue;
    }
    found.push([i, i + len]);
    i += len;
  }
  return found;
}

/** A digit and where it stands in the text. */
interface Digit {
  at: number;
  end: number;
  value: string;
}

const CARD_TALK = /\b(?:card|visa|master\s?card|amex|american express|discover|maestro|cvv2?|cvc2?|expir(?:y|es|ation)|debit|credit)\b|কার্ড/iu;

function redactCards(text: string): Redacted {
  const runs: Digit[][] = [];
  for (const m of text.matchAll(RUN)) {
    const digits: Digit[] = [];
    let at = m.index;
    for (const ch of m[0]) {
      if (IS_DIGIT.test(ch)) {
        digits.push({ at, end: at + ch.length, value: digitValue(ch) });
      }
      at += ch.length;
    }
    runs.push(digits);
  }
  const cuts: [number, number][] = [];
  const cut = (digits: Digit[], from: number, to: number) => cuts.push([(digits[from] as Digit).at, (digits[to - 1] as Digit).end]);
  const valueOf = (digits: Digit[]) => digits.map((d) => d.value).join("");
  for (const r of runs) {
    for (const [from, to] of cardsIn(valueOf(r))) {
      cut(r, from, to);
    }
  }
  // "The first eight are 41111111 and the last eight 11111111": groups with a few words in between.
  if (CARD_TALK.test(text.replaceAll(CARD_MARK, ""))) {
    const groups = runs.filter((r) => r.length >= 2 && r.length <= 12);
    for (let i = 0; i < groups.length; i++) {
      const joined = [...(groups[i] as Digit[])];
      for (let j = i + 1; j < groups.length && j < i + 6; j++) {
        const next = groups[j] as Digit[];
        if ((next[0] as Digit).at - (joined.at(-1) as Digit).end > 40 || joined.length + next.length > 19) {
          break;
        }
        joined.push(...next);
        const digits = valueOf(joined);
        if (brandLengths(digits).includes(digits.length) && luhn(digits)) {
          cut(joined, 0, joined.length);
          break;
        }
      }
    }
  }
  if (cuts.length === 0) {
    return { text, count: 0 };
  }
  cuts.sort((a, b) => a[0] - b[0]);
  let out = "";
  let pos = 0;
  let count = 0;
  for (const [from, to] of cuts) {
    if (from < pos) {
      pos = Math.max(pos, to); // overlaps the one before
      continue;
    }
    out += text.slice(pos, from) + CARD_MARK;
    pos = to;
    count += 1;
  }
  return { text: out + text.slice(pos), count };
}

/** Secrets by their shape. Where a label gives one away ("cvv: 123"), the label stays and the value goes. */
const SECRETS: readonly [RegExp, string][] = [
  [/-----BEGIN [A-Z ]{0,30}PRIVATE KEY-----[\s\S]{0,20000}?(?:-----END [A-Z ]{0,30}PRIVATE KEY-----|$)/g, SECRET_MARK],
  [/%B\d{1,19}\^[^\n?]{0,100}\??|;\d{1,19}=\d{4,40}\??/g, CARD_MARK], // magnetic stripe data
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,200}/g, SECRET_MARK],
  [/\bwhsec_[A-Za-z0-9+/=]{8,200}/g, SECRET_MARK],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,255}|github_pat_[A-Za-z0-9_]{20,255})/g, SECRET_MARK],
  [/\bxox[abeoprs]-[A-Za-z0-9-]{10,255}/g, SECRET_MARK],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, SECRET_MARK],
  [/\bsk-[A-Za-z0-9_-]{20,255}/g, SECRET_MARK],
  [/\beyJ[A-Za-z0-9_-]{8,2000}\.[A-Za-z0-9_-]{8,4000}\.[A-Za-z0-9_-]{8,1000}/g, SECRET_MARK], // a signed token
  [/\b(bearer\s{1,3})[A-Za-z0-9._~+/=-]{16,2000}/gi, `$1${SECRET_MARK}`],
  [/\b((?:cvv2?|cvc2?|cid|security\s{1,3}code)(?:\s{0,3}(?:number|no\.?|code|is|:|=|-|#)){0,3}\s{0,3})\p{Nd}{3,4}(?!\p{Nd})/giu, `$1${SECRET_MARK}`],
  [/\b((?:otp|passcode|one[- ]time (?:code|password)|verification code)(?:\s{0,3}(?:number|no\.?|is|:|=|-|#)){0,3}\s{0,3})\p{Nd}{4,8}(?!\p{Nd})/giu, `$1${SECRET_MARK}`],
  [/\b(pin(?!\s?code)(?:\s{0,3}(?:number|no\.?|is|:|=|#)){1,3}\s{0,3})\p{Nd}{4,8}(?!\p{Nd})/giu, `$1${SECRET_MARK}`],
  [/\b(pin\s{0,3}-?\s{0,3})\p{Nd}{4}(?!\p{Nd})/giu, `$1${SECRET_MARK}`], // six digits are a postal code: "PIN - 560001"
  [/\b((?:password|passwd|passphrase|pwd|api[_ -]?key|secret[_ -]?key|access[_ -]?token)\s{0,3}(?:is\s{0,3})?[:=]\s{0,3})(?!\[secret)[^\s,;]{4,200}/gi, `$1${SECRET_MARK}`],
  // "my password is hunter2" and "password - hunter2", but not "my password is wrong"
  [/\b((?:password|passwd|passphrase|pwd)\s{1,3}(?:is|-|–)\s{1,3})(?=[^\s,;]{0,60}[\d!@#$%^&*])(?!\[secret)[^\s,;]{4,200}/gi, `$1${SECRET_MARK}`],
];

/** Removes card numbers and secrets. Applying it again changes nothing. */
export function redact(input: string): Redacted {
  let text = input;
  let count = 0;
  for (const [re, mark] of SECRETS) {
    text = text.replace(re, (_, label: unknown) => {
      count += 1;
      return mark.replace("$1", () => (typeof label === "string" ? label : ""));
    });
  }
  // Removing one number can change how the digits around it read: go on until nothing is found.
  for (let pass = 0; pass < 10; pass++) {
    const r = redactCards(text);
    if (r.count === 0) {
      return { text, count };
    }
    text = r.text;
    count += r.count;
  }
  throw new Error("the redactor did not settle: the text is not stored");
}

/** Whether anything shaped like a card number is left: what INV-SUP-4's scan and tests ask. */
export function holdsCardNumber(text: string): boolean {
  return redactCards(text).count > 0;
}

/** Hides email addresses and phone numbers as well, for readers that need the story and not the person (ai). */
export function mask(text: string): string {
  return text
    .replace(/[^\s@<>"'(),;:]{1,64}@[^\s@<>"'(),;:]{1,255}\.[^\s@<>"'(),;:.]{2,24}/gu, "[email]")
    .replace(/(?<![\p{Nd}+])(?!(?:19|20)\d{2}-\d{2}-\d{2})\+?\p{Nd}(?:[\s().-]{0,3}\p{Nd}){8,14}(?!\p{Nd})/gu, "[phone]");
}
