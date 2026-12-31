import type { WebLoadedFragmentPoint, WebTextPoint } from "@matchwire/edition";
import {
  editionWebFragmentLoads,
  editionWebFragmentTexts,
} from "./edition-web-fragment-functions.server";

/**
 * What a page's loader gets for a point that loads, to spread into its own
 * route data: `{ [point.id]: data }` when the fragment at the point has data
 * to render, and an object with no key otherwise — a build without a
 * fragment there, or a `load` that answered `null` or nothing. The page reads
 * the key back with `webFragmentData` (./components/fragment-point.tsx).
 *
 * `args` is what the point declares its `load` receives: the page hands
 * over the values of its own the fragment needs, and names no other. A
 * `load` that throws fails the page's loader with the same error.
 *
 * The return type names no key on purpose: a point's data is read through
 * the point, never by spelling its id.
 */
export async function loadWebFragment<TLoadArgs, TData>(
  point: WebLoadedFragmentPoint<object, TLoadArgs, TData>,
  // The point alone decides the type, so an argument written in the call that
  // the point does not declare is refused. An object built elsewhere may still
  // carry more: types cannot hold that, and the `load` is handed it whole.
  args: NoInfer<TLoadArgs>,
): Promise<object> {
  if (!Object.hasOwn(editionWebFragmentLoads, point.id)) return {};
  const load = editionWebFragmentLoads[point.id] as (args: TLoadArgs) => unknown;
  const data = await load(args);
  return data === null || data === undefined ? {} : { [point.id]: data };
}

/**
 * The sentence the fragment at a text point has for `args`, or `null`: a
 * build without a fragment there has none, and a fragment answers `null` for
 * a case it has no words for. The caller then says what it would have said
 * without the point.
 *
 * `args` is what the point declares — a translator among them when the
 * sentence is the reader's language's — and the caller names no other. The
 * function answers at once. One that answers anything but a sentence or
 * `null` — a promise, a number — throws here, rather than reach a page as
 * `[object Promise]`. Server code only: a module the browser also loads
 * cannot ask.
 */
export function webFragmentText<TArgs>(
  point: WebTextPoint<TArgs>,
  // The point alone decides the type, as it does for `loadWebFragment`.
  args: NoInfer<TArgs>,
): string | null {
  if (!Object.hasOwn(editionWebFragmentTexts, point.id)) return null;
  const answer = (editionWebFragmentTexts[point.id] as (args: TArgs) => unknown)(args);
  if (answer !== null && typeof answer !== "string") {
    throw new Error(
      `The fragment at the text point "${point.id}" answered neither a sentence nor null ` +
        `(${answer instanceof Promise ? "a promise" : typeof answer}) — its function returns ` +
        "a string, or null for a case it has no words for, and returns it at once.",
    );
  }
  return answer;
}
