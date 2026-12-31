/**
 * Every character a mail client may draw as a line break: CR, LF, VT, FF,
 * NEL and the Unicode line and paragraph separators. Other whitespace (the
 * narrow no-break space `Intl.DateTimeFormat` puts in an English time) is
 * left alone unless it touches a break.
 */
const LINE_BREAK_RUN = /[\n\v\f\r\u0085\u2028\u2029]+/;

/**
 * Fold a value that a person wrote into one line before it enters a mail:
 * each run of line breaks, with the whitespace around it, becomes one space.
 * A value that keeps its breaks could add lines and paragraphs to the text
 * part, which is the skeleton the HTML part is derived from. Split-and-trim
 * instead of one regex keeps the cost linear in the value's length.
 */
export function toSingleLine(value: string): string {
  const pieces = value.split(LINE_BREAK_RUN);
  if (pieces.length === 1) {
    return value;
  }
  const first = (pieces[0] ?? "").trimEnd();
  const last = (pieces.at(-1) ?? "").trimStart();
  const middle = pieces
    .slice(1, -1)
    .map((piece) => piece.trim())
    .filter((piece) => piece !== "");
  return [first, ...middle, last].join(" ");
}
