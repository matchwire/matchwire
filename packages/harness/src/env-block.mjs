// The `just ee-dev` block in `.env`: its markers, the two variables it carries,
// and the pure readers of a `.env` text (ADR-0248, ADR-0125).
//
// This is the one home of the block's shape. `ee-dev.mjs` WRITES the block and
// re-exports these names for its callers; `worktree-create.mjs` only strips it
// when carrying a `.env` into a new checkout, and under `@matchwire/harness`
// that script travels without the EE seam or the public-only gate the writer
// imports (docs/decisions/0250). So the readers live here, with no import outside `node:`
// builtins — and there is none of those either.

/** The `.env` block: the only lines automation writes there (ADR-0125). */
export const ENV_BLOCK_START = "# >>> ee-dev (just ee-dev; remove with just ee-off)";
export const ENV_BLOCK_END = "# <<< ee-dev";
export const ENV_VARIABLES = ["MW_EE_MODULE", "MW_EE_WEB_MODULE"];

/** The block's line range in `lines` (inclusive indices), or `null`; a missing end marker runs to the last line. */
function envBlockRange(lines) {
  const start = lines.indexOf(ENV_BLOCK_START);
  if (start === -1) return null;
  const endOffset = lines.slice(start).indexOf(ENV_BLOCK_END);
  return { start, end: endOffset === -1 ? lines.length - 1 : start + endOffset };
}

/**
 * `text` without its ee-dev block (markers included, one trailing newline
 * taken with it), and whether one was there. Only the first block is
 * recognised; a stray end marker without a start is left alone.
 */
export function stripEnvBlock(text) {
  const lines = text.split("\n");
  const range = envBlockRange(lines);
  if (range === null) return { text, hadBlock: false };
  lines.splice(range.start, range.end - range.start + 1);
  return { text: lines.join("\n"), hadBlock: true };
}

export const hasEnvBlock = (text) => text.split("\n").includes(ENV_BLOCK_START);

/** `MW_EE_*` assignments OUTSIDE the block — the maintainer's own lines, never touched — numbered as in the file. */
export function handWrittenEnvLines(text) {
  const lines = text.split("\n");
  const range = envBlockRange(lines);
  return lines
    .map((line, index) => ({ line, number: index + 1 }))
    .filter(({ number }) => range === null || number - 1 < range.start || number - 1 > range.end)
    .filter(({ line }) => ENV_VARIABLES.some((name) => line.startsWith(`${name}=`)));
}
