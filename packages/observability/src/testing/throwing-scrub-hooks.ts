/**
 * Node loader hooks (`module.register`) that swap the built scrubber for one
 * that throws on a marked input, for the apps' wire tests. Registered by
 * `./throwing-scrub.ts`; runs on Node's hooks thread, so it reads no test
 * state — the mark comes to the swapped module through the child's environment.
 *
 * Only `dist/scrub.js` — the module beside this file's parent — is swapped,
 * and of it only `scrubSentryEvent` and `scrubSentryEnvelope`: each throws a
 * `RangeError` when the JSON of its input contains `PROBE_SCRUB_THROW_MARK`,
 * and is the real function otherwise. Every other export stays real. The real
 * module is loaded under the same URL with a query, which this hook passes
 * through untouched.
 *
 * Why a loader hook: the scrubber has no input left that makes it throw, and
 * the product code gets no test switch. The init under test loads
 * `dist/scrub-hooks.js`, whose import of `./scrub.js` the build keeps external
 * (`tsup.config.ts`) so it resolves to this one URL.
 */
import type { LoadHook } from "node:module";

const SCRUB_URL = new URL("../scrub.js", import.meta.url).href;
const REAL_SCRUB_URL = `${SCRUB_URL}?real`;

/** The variable the swapped module reads the mark from, in the child. */
export const THROW_MARK_VARIABLE = "PROBE_SCRUB_THROW_MARK";

const SHIM = `
import * as real from ${JSON.stringify(REAL_SCRUB_URL)};
export * from ${JSON.stringify(REAL_SCRUB_URL)};
const mark = process.env[${JSON.stringify(THROW_MARK_VARIABLE)}];
const marked = (input) => {
  if (!mark) return false;
  try {
    return JSON.stringify(input).includes(mark);
  } catch {
    return false;
  }
};
export function scrubSentryEvent(event, options) {
  if (marked(event)) throw new RangeError("probe: the scrub was made to fail");
  return real.scrubSentryEvent(event, options);
}
export function scrubSentryEnvelope(envelope, options) {
  if (marked(envelope)) throw new RangeError("probe: the scrub was made to fail");
  return real.scrubSentryEnvelope(envelope, options);
}
`;

export const load: LoadHook = (url, context, nextLoad) => {
  if (url !== SCRUB_URL) return nextLoad(url, context);
  return { format: "module", shortCircuit: true, source: SHIM };
};
