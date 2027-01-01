// Deterministic-pin builder shared by the phrase-pinning lanes in tests.mjs. A mustKeep /
// mustContain phrase that carries a digit is matched by numeric VALUE,
// regardless of digit width (７年 and 7年 both mean seven years) or
// grouping separators (1200万 and 1,200万 both mean 12 million).
// The people counters 名 and 人 after a digit count the same thing (5名 and 5人
// both mean five people), so they match too.
// Changes to 1300万 (13 million) or 8年 (eight years) fail. The judge rubric grades
// facts by value, so a notation-sensitive icontains pin would contradict it,
// and Japanese model output picks either width freely.
// Digit-free phrases keep promptfoo's plain icontains. Plain JS on purpose
// (promptfoo loads it directly); the vitest type surface is numeric-pin.d.mts.

/** Full-width digits (U+FF10–U+FF19), folded to their ASCII counterparts. */
const FULL_WIDTH_DIGIT = /[０-９]/g;

/** Grouping separators recognized between digits: half- and full-width comma. */
const GROUPING_SEPARATOR = /(?<=[0-9])[,，](?=[0-9])/g;

/** Only spaces before a known unit are optional. Keep separate numbers separate. */
const JAPANESE_UNIT = "(?:[万名人年倍分件]|時間)";
const SPACE_BEFORE_UNIT = new RegExp(`(?<=[0-9])[ \u3000]+(?=${JAPANESE_UNIT})`, "g");
const LEADING_QUANTITY = new RegExp(`^[0-9]+(?:[.．][0-9]+)?${JAPANESE_UNIT}`);

/** The people counter 名 right after a digit, folded to 人. */
const PEOPLE_COUNTER = /(?<=[0-9])名/g;

/** True when the phrase carries a digit in either width. */
export function hasDigit(text) {
  return /[0-9０-９]/.test(text);
}

/**
 * Folds numeral notation to one form: full-width digits become ASCII, then
 * digit-grouping separators are removed. Width folds FIRST so a fully
 * full-width figure (１，２００万, or 12 million) also loses its separator. Remove spaces
 * before Japanese units before folding the people counter 名 to 人.
 */
export function normalizeNumerals(text) {
  return text
    .replace(FULL_WIDTH_DIGIT, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
    .replace(GROUPING_SEPARATOR, "")
    .replace(SPACE_BEFORE_UNIT, "")
    .replace(PEOPLE_COUNTER, "人");
}

/** Case-insensitive containment after numeral normalization of both sides. */
export function containsNumericPin(output, phrase) {
  const text = normalizeNumerals(output).toLowerCase();
  const pin = normalizeNumerals(phrase).toLowerCase();
  if (!LEADING_QUANTITY.test(pin)) return text.includes(pin);

  // Skip a suffix of a larger number but keep looking, as in 13名から3名へ.
  for (let start = text.indexOf(pin); start !== -1; start = text.indexOf(pin, start + 1)) {
    const prefix = text.slice(Math.max(0, start - 2), start);
    if (!/[0-9][.．]?$/.test(prefix)) return true;
  }
  return false;
}

/**
 * Builds the assert for one deterministic pin phrase: plain icontains for a
 * digit-free phrase, a value-tolerant javascript assert (named
 * `numeric-pin: <phrase>` so the representation is pinnable) otherwise.
 */
export function deterministicPin(phrase) {
  if (!hasDigit(phrase)) {
    return { type: "icontains", value: phrase };
  }
  return {
    type: "javascript",
    value: (output) => containsNumericPin(String(output), phrase),
    metric: `numeric-pin: ${phrase}`,
  };
}
