import { type CSSProperties, type ReactNode, useLayoutEffect, useState } from "react";
import type { InPageTabMove } from "../lib/in-page-move";
import { cn } from "./ui/cn";
import { Spinner } from "./ui/icons";

/**
 * The waiting face of an in-page move (design README §8 inline progress): one
 * `Spinner` laid over the head of the lens container, `absolute` so the list
 * below never shifts. Drawn only while the move has outlasted the panel
 * budget (`InPageTabMove.overdue`); the container's `aria-busy` carries the
 * state for assistive technology and the glyph stays decorative.
 *
 * The face sits in a zero-height `sticky` seat at the container's head
 * (D-242): in flow, so the seat is the container's first child and pushes
 * nothing down, and `sticky` at the shell header's measured bottom edge so
 * the glyph follows the viewport right under the header for as long as any
 * part of the container is in view — the person who pressed a pager below
 * the fold sees the wait where they are. The offset is measured, not spelled:
 * the shell's sticky header is 58px on most pages and 99px where the staff
 * sub-navigation row joins it at `lg`, and a fixed `top-12` would put the
 * glyph under it. A face without a shell header (the public chrome's header
 * is not sticky) sits 48px down, where it always sat. A short container whose
 * head is in view draws it where it always sat. The seat asks two things of the container:
 * no `space-y-*` on the container's own box (the seat would eat one gap, and
 * the `m-0` face is ADR-0238's banned child), and no overflow-clipping
 * ancestor between the seat and the document's scroll.
 */
export function InPagePending() {
  const top = useShellHeaderBottom();
  return (
    <div
      className="sticky top-(--in-page-seat-top) z-10 h-0"
      style={{ "--in-page-seat-top": `${top}px` } as CSSProperties}
      data-testid="tab-pending"
    >
      <p className="absolute top-0 right-0 m-0 flex items-center gap-2 text-body text-fg-muted">
        <Spinner />
      </p>
    </div>
  );
}

/** Where the seat sits when no sticky shell header is found (the public chrome, a test). */
const SEAT_TOP_FALLBACK_PX = 48;

/**
 * The bottom edge of the shell's sticky header, measured once when the face
 * mounts (a layout effect, so the first paint already has it). The header is
 * the hydration beacon `shell-header`; a page without it, or a header that
 * has scrolled away because it is not sticky, measures nothing and the seat
 * takes the fallback.
 */
function useShellHeaderBottom(): number {
  const [bottom, setBottom] = useState(SEAT_TOP_FALLBACK_PX);
  useLayoutEffect(() => {
    const header = document.querySelector('[data-testid="shell-header"]');
    const measured = header?.getBoundingClientRect().bottom ?? 0;
    if (measured > 0) setBottom(Math.round(measured));
  }, []);
  return bottom;
}

export type InPageLensProps = {
  /** The rail's view of the in-flight move (`useInPageTabMove`). */
  move: InPageTabMove;
  children: ReactNode;
  className?: string;
  "data-testid"?: string;
};

/**
 * The lens container of a face that draws no tab panel — a `LinkTabs` rail
 * with the list bundle (range line, list, pager) or the empty face below it,
 * or a pager's own section (the job's ended lens). It plays the part
 * `TabsContent` plays on the decisions page: while a marked move loads it
 * says `aria-busy="true"` over the PREVIOUS content, still drawn, and past
 * the panel budget it wears {@link InPagePending}; the read's return swaps
 * the content in one commit. The rail and the pager above and below it stay
 * operable — neither is `disabled` nor `aria-busy`. The container's box
 * carries no `space-y-*` and sits under no overflow-clipping ancestor (the
 * seat's two conditions, {@link InPagePending}); a bundle that wants a
 * `space-y-*` puts it on a child of the container. The box is NOT positioned:
 * the seat is, and that is all the face needs — a `relative` here made the
 * box a positioned ancestor that Chromium composited in one scene (the
 * members' armed role confirm), re-rasterising every glyph inside it, so at
 * rest the container adds exactly one attribute, `aria-busy="false"`.
 */
export function InPageLens({ move, children, className, ...props }: InPageLensProps) {
  return (
    <div
      aria-busy={move.busy ? "true" : "false"}
      className={cn(className)}
      data-testid={props["data-testid"]}
    >
      {move.overdue ? <InPagePending /> : null}
      {children}
    </div>
  );
}
