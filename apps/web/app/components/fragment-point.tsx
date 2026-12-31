import type {
  WebFragmentPoint,
  WebFragmentPointDeclaration,
  WebLoadedFragmentPoint,
} from "@matchwire/edition";
import type { ComponentType, ReactNode } from "react";
import { editionWebFragmentComponents } from "../edition-web-fragment-table";

/** Whether the build includes a component here, before the page sets up its props. */
export function hasWebFragment(point: WebFragmentPointDeclaration): boolean {
  return Object.hasOwn(editionWebFragmentComponents, point.id);
}

/**
 * A place in a page where an EE module's fragment goes. The page names the
 * point, hands over the props the point declares and — at a point that
 * loads — the data its loader got for it. With a fragment at the point, that
 * fragment's component is rendered with exactly those; without one, nothing
 * is. The element adds no markup of its own, so a fragment inside a card is
 * the card's own child.
 *
 * At a point that loads, `data` is required and may be `undefined`: that is
 * what the page has when its loader got nothing for the point, and then
 * nothing is rendered, fragment or not.
 */
export function FragmentPoint<TProps extends object>(
  props: { readonly point: WebFragmentPoint<TProps> } & TProps,
): ReactNode;
export function FragmentPoint<TProps extends object, TData>(
  props: {
    readonly point: WebLoadedFragmentPoint<TProps, never, TData>;
    readonly data: TData | undefined;
  } & TProps,
): ReactNode;
export function FragmentPoint({
  point,
  ...handed
}: {
  readonly point: WebFragmentPointDeclaration;
  readonly data?: unknown;
}): ReactNode {
  if (!hasWebFragment(point)) return null;
  if (point.load && handed.data === undefined) return null;
  const Fragment = editionWebFragmentComponents[point.id] as ComponentType<object>;
  return <Fragment {...handed} />;
}

/**
 * What a page's route data holds for a point that loads: the data its loader
 * spread in from `loadWebFragment`, or `undefined` when the data has no key
 * for the point — a build without a fragment there, or a fragment whose
 * `load` had nothing to render. A page that shows something only around a
 * fragment asks this, and hands the answer to `FragmentPoint` as `data`.
 */
export function webFragmentData<TData>(
  point: WebLoadedFragmentPoint<object, never, TData>,
  routeData: unknown,
): TData | undefined {
  if (typeof routeData !== "object" || routeData === null) return undefined;
  if (!Object.hasOwn(routeData, point.id)) return undefined;
  return (routeData as Readonly<Record<string, TData>>)[point.id];
}
