/**
 * Whether a drafted note carries a mail address or a phone number (product canon §6). The prompt forbids
 * both; this check holds when the model writes one anyway. A name, a postal address, a messaging handle and a
 * private condition are beyond it: those rest on the prompt alone.
 */

/** Marks that stand for a hyphen between the groups of a number, after NFKC. A range's 〜 is not one. */
const HYPHENS = /[\u2010-\u2015\u2212\u2500\u30fb\u30fc]/g;

const EMAIL = /[a-z0-9._%+-]\s*@\s*[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i;

/** A leading `+` and at least nine digits, in any grouping. The `++` of a language's name is not one. */
const INTERNATIONAL_PHONE = /(?<!\+)\+\d(?:[\s().-]{0,5}\d){8}/;

/** 3-3-4 digits with marks between the groups: the North American form. */
const NORTH_AMERICAN_PHONE = /(?<!\d)[2-9]\d{2}[\s().-]{1,3}\d{3}[\s.-]{1,3}\d{4}(?!\d)/;

/** Up to three whole groups of digits from a leading 0. The lookahead reads every start, also inside a match. */
const ZERO_LED_GROUPS = /(?<!\d)(?=(0[1-9]\d*(?:[\s().-]{1,5}\d+){0,2}))/g;

/**
 * Whether the groups open with a domestic number: ten or eleven digits in one, two or three whole groups.
 * What follows the number — opening hours, a year on the next line — never hides it.
 */
function opensWithDomesticPhone(run: string, before: string): boolean {
  const groups = run.split(/\D+/);
  return groups.some((group, index) => {
    const { length } = groups.slice(0, index + 1).join("");
    if (length !== 10 && length !== 11) return false;
    // One unbroken group after a digit and a mark is a decimal or the tail of a reference number.
    if (index === 0) return !/\d[.,-]$/.test(before);
    return group.length >= 3;
  });
}

/** Whether the text holds a mail address or a phone number, in full or half width. */
export function carriesContactDetail(text: string): boolean {
  const folded = text.normalize("NFKC");
  if (EMAIL.test(folded)) return true;
  const digits = folded.replace(HYPHENS, "-");
  if (INTERNATIONAL_PHONE.test(digits) || NORTH_AMERICAN_PHONE.test(digits)) return true;
  return [...digits.matchAll(ZERO_LED_GROUPS)].some(({ 1: run = "", index }) =>
    opensWithDomesticPhone(run, digits.slice(0, index)),
  );
}
