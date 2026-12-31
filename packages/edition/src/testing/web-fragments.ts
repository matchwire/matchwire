import {
  declareWebFragmentPoint,
  declareWebTextPoint,
  type WebFragmentContribution,
  type WebFragmentPointDeclaration,
} from "../slots/web-fragments";

/**
 * A point for tests, which no page renders: its fragment takes a `label` and
 * does not load. It is not in `webFragmentPoints`: that list is the places
 * the web app's pages render, and this is a place for a test to fill.
 */
export const testEeFragmentPoint = declareWebFragmentPoint<{ readonly label: string }>(
  "test-ee.fragment",
);

/**
 * The same, for a point that loads: its `load` takes a `seed` and answers a
 * `count`, which the component receives as `data` beside the `label`.
 */
export const testEeLoadedFragmentPoint = declareWebFragmentPoint<
  { readonly label: string },
  { readonly seed: number },
  { readonly count: number }
>("test-ee.loaded-fragment", { load: true });

/**
 * One fragment to put in a bundle: `[oneWebFragment(point, { component })]`,
 * with `load` beside `component` for a point that loads. The files are the
 * caller's: a component lives in the package that builds it, and an entry
 * names it by absolute path. Each call returns a new plain object. It holds
 * nothing to call, so it has no `calls`.
 */
export function oneWebFragment(
  point: Pick<WebFragmentPointDeclaration, "id">,
  files: { readonly component: string; readonly load?: string },
): WebFragmentContribution {
  return {
    point: point.id,
    component: files.component,
    ...(files.load === undefined ? {} : { load: files.load }),
  };
}

/**
 * A text point for tests, which no server code asks: its function takes a
 * `code` and answers the sentence for it. Not in `webFragmentPoints` either.
 */
export const testEeTextPoint = declareWebTextPoint<{ readonly code: string }>("test-ee.text");

/**
 * One fragment for a text point to put in a bundle: `[oneWebText(point,
 * file)]`. `file` is the caller's, like the files of `oneWebFragment`. Each
 * call returns a new plain object, and it has no `calls`.
 */
export function oneWebText(
  point: Pick<WebFragmentPointDeclaration, "id">,
  file: string,
): WebFragmentContribution {
  return { point: point.id, text: file };
}
