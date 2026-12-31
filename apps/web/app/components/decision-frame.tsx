import type { ComponentProps, CSSProperties, ReactNode } from "react";
import { fitLength, pageRailLengthsOf, type RailLengths } from "../lib/page-rail-height";
import { cn } from "./ui/cn";

export type DecisionFrameProps = Omit<ComponentProps<"div">, "style"> & {
  /**
   * The part of the rail through the end of the decision controls can stay fixed. It
   * comes first in the DOM for keyboard and screen reader users.
   */
  rail: ReactNode;
  /**
   * Optional content below the controls. Without it, the entire rail can stay fixed.
   * With it, this frame owns spacing. Use `gap-3` in one column and the matching gap
   * in `decision-rail` in `app.css` for two columns. The wrappers inherit that gap and
   * the mask below the header preserves it. Keep gap utilities out of `railClassName`.
   */
  railRest?: ReactNode;
  /** Pass the translated accessible name for the aside landmark. */
  railLabel: string;
  /** The caller styles the rail and its cards. The frame positions them. */
  railClassName?: string;
  railTestId?: string;
  /** Additional body classes to combine with `min-w-0`. */
  bodyClassName?: string;
  bodyTestId?: string;
};

const HELD_PART = ":scope > [data-rail-held-part]";
const REST_PART = ":scope > [data-rail-rest-part]";

/**
 * The foot of the last box drawn in `part`. A child with no box at all — a
 * wrapper that only passes its children on — is read through; a box folded
 * to no height is not drawn, and neither is what it clips.
 */
function footOf(part: Element): number | null {
  for (let box = part.lastElementChild; box !== null; box = box.previousElementSibling) {
    const rect = box.getBoundingClientRect();
    if (rect.height > 0) return rect.bottom;
    const inner = rect.width > 0 ? null : footOf(box);
    if (inner !== null) return inner;
  }
  return null;
}

/** The part to hold, the rest, and the gap the rail keeps between them. */
function partsOf(rail: HTMLElement) {
  const held = rail.querySelector(HELD_PART);
  const rest = rail.querySelector(REST_PART);
  if (held === null || rest === null) return null;
  const gap = Number.parseFloat(getComputedStyle(rail).rowGap);
  const heldBox = held.getBoundingClientRect();
  return { held, rest, heldBox, restStart: heldBox.height + (Number.isNaN(gap) ? 0 : gap) };
}

/**
 * The heights that decide what is pinned (the rail's utilities in `app.css`).
 *
 * A rail with no rest is one box: its own height.
 *
 * A rail with a rest hands over two, each counted inside the part it belongs
 * to — the two parts are held apart, so a length across both would move
 * with the page:
 * - the height that has to fit for the hands to be pinned: from the top of
 *   the part to hold to the foot of the last box drawn in it;
 * - the height that has to fit for the rest to be pinned too: down to the
 *   foot of the last box drawn in the rest.
 * A part to hold with nothing drawn in it is counted as the whole rail. In
 * one column the parts have no box of their own and nothing is pinned.
 */
function railHeights(rail: HTMLElement): RailLengths {
  const parts = partsOf(rail);
  if (parts === null) {
    return { "--page-rail-height": fitLength(rail.getBoundingClientRect().height) };
  }
  const restFoot = footOf(parts.rest);
  const whole =
    restFoot === null
      ? parts.heldBox.height
      : parts.restStart + restFoot - parts.rest.getBoundingClientRect().top;
  const heldFoot = footOf(parts.held);
  return {
    "--page-rail-height": fitLength(heldFoot === null ? whole : heldFoot - parts.heldBox.top),
    "--page-rail-whole-height": fitLength(whole),
  };
}

/**
 * Where the rest starts under the rail's top edge: the part to hold and the
 * gap under it — not rounded, a pinned rest stands exactly there.
 */
function restStart(rail: HTMLElement): RailLengths {
  const parts = partsOf(rail);
  return parts === null ? {} : { "--page-rail-rest-start": `${parts.restStart}px` };
}

const handRailLengths = pageRailLengthsOf({
  fits: railHeights,
  places: restStart,
  parts: (rail) => rail.querySelectorAll(`${HELD_PART}, ${REST_PART}`),
});

/** The two parts take a box of their own where the rail stands beside the body. */
const PART = "contents min-[941px]:flex min-[941px]:flex-col";

/**
 * Decision layout (§2). Below 941px, the rail precedes the body and its two wrappers
 * use `display: contents` to avoid extra gaps. From 941px, the body takes 2fr beside a
 * `minmax(300px,1fr)` rail with `gap-5`.
 *
 * The rail sticks only if the controls fit below the header (D-377). If the entire
 * rail fits, keep it together. Otherwise let the content below the controls scroll
 * with the page (D-380). The caller supplies `<main>`, `PageHeader` and `Banner`
 * outside the grid and owns colors and copy.
 */
export function DecisionFrame({
  rail,
  railRest,
  railLabel,
  railClassName,
  railTestId,
  bodyClassName,
  bodyTestId,
  className,
  children,
  ...rest
}: DecisionFrameProps) {
  return (
    <div
      className={cn(
        "grid grid-cols-1 items-start gap-5 min-[941px]:grid-cols-(--decision-cols)",
        className,
      )}
      style={{ "--decision-cols": "minmax(0,2fr) minmax(300px,1fr)" } as CSSProperties}
      {...rest}
    >
      <aside
        ref={handRailLengths}
        aria-label={railLabel}
        className={cn(
          "order-first",
          railClassName,
          "min-[941px]:order-last",
          railRest === undefined
            ? "min-[941px]:page-rail"
            : "flex flex-col gap-3 min-[941px]:decision-rail",
        )}
        data-testid={railTestId}
      >
        {railRest === undefined ? (
          rail
        ) : (
          <>
            <div className={cn(PART, "min-[941px]:decision-rail-held")} data-rail-held-part="">
              {rail}
            </div>
            <div
              className={cn(PART, "empty:hidden min-[941px]:decision-rail-rest")}
              data-rail-rest-part=""
            >
              {railRest}
            </div>
          </>
        )}
      </aside>
      <div className={cn("min-w-0", bodyClassName)} data-testid={bodyTestId}>
        {children}
      </div>
    </div>
  );
}
