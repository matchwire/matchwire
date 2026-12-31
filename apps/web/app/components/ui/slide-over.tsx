import { Dialog as SlideOverPrimitive } from "radix-ui";
import {
  type ComponentProps,
  type FocusEvent as ReactFocusEvent,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { Button, ButtonLink } from "./button";
import { cn, FOCUS_RING } from "./cn";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "./disclosure";
import { ExpandIcon } from "./icons";
import { LAYER } from "./layers";
import { OverlayOpenerMemory, useOverlayCloseFocus } from "./overlay-close-focus";
import { leaveUsedEscape, OverlayEscape, useOverlayEscapeSeat } from "./overlay-escape";
import { type OverlayOpenFocusTarget, overlayOpenAutoFocus } from "./overlay-open-focus";

/**
 * Right-anchored Radix Dialog for business content: list detail panels and
 * side-by-side reference, wide by default (`max-w-2xl`). Sheet stays the
 * mobile-navigation drawer (`max-w-sm`) — the two share plumbing but not a
 * contract. Radix supplies the focus trap, Escape and overlay close, focus
 * return, and the layered dismissal stack: a popover or a second stacked
 * SlideOver opened inside closes first, one layer per Escape. Deep-link
 * consumers control `open`; with no trigger the closing focus returns to
 * what held it when the panel appeared (`overlay-close-focus.ts`), and a
 * consumer's `onCloseAutoFocus` overrides that. No entry animation, matching
 * Dialog/Sheet. Below `md` the panel is the full viewport — a narrow screen
 * gets the whole surface rather than a page navigation, so `?panel=`
 * selection, Escape and focus return keep working there.
 * Stacked layers re-rank one Scheduler task after the upper one paints: until
 * that re-rank the lower layer still owns Escape. The re-rank leaves two DOM
 * traces — the upper layer's `pointer-events` goes `none` → `auto`, the
 * lower layer's goes `auto` → `none` — and the e2e walks wait for the upper
 * one (`apps/web-e2e/helpers/slide-over.ts`, `awaitUpperLayerOwnsEscape`)
 * before an Escape meant for the upper layer (the window is pinned in
 * `slide-over.test.tsx`).
 */

export const SlideOver = SlideOverPrimitive.Root;
export const SlideOverTrigger = SlideOverPrimitive.Trigger;

export type SlideOverContentProps = ComponentProps<typeof SlideOverPrimitive.Content> & {
  /** Names the opening focus; default = first non-link tabbable, i.e. Close (`overlay-open-focus.ts`). */
  openFocusTarget?: OverlayOpenFocusTarget;
};

export function SlideOverContent({
  className,
  children,
  onOpenAutoFocus,
  onCloseAutoFocus,
  ref,
  onEscapeKeyDown,
  openFocusTarget,
  ...props
}: SlideOverContentProps) {
  // Closed, focus returns to what held it when the face appeared, unless the
  // consumer names a destination of its own (§12, D-361).
  const closeFocus = useOverlayCloseFocus(onCloseAutoFocus, ref);
  // Under a toast fired after the face opened, Escape is still the face's;
  // on either road, a key used inside the face is not a close
  // (`overlay-escape.ts`).
  const escapeSeat = useOverlayEscapeSeat();
  return (
    <SlideOverPrimitive.Portal>
      {/* Scheme-following scrim: bg token at 60%, matching Dialog/Sheet. */}
      <SlideOverPrimitive.Overlay className={cn(LAYER.scrim, "fixed inset-0 bg-bg/60")} />
      <SlideOverPrimitive.Content
        // Radix hides outside content with aria-hidden; the explicit
        // aria-modal keeps the contract visible to AT and tests (§12).
        aria-modal="true"
        data-slide-over-scroll=""
        // The layer comes last so a consumer's `className` cannot override it.
        className={cn(
          "slide-over-scroll fixed inset-0 flex w-full flex-col overflow-y-auto bg-surface text-fg md:inset-y-0 md:left-auto md:max-w-2xl md:border-border md:border-l",
          className,
          LAYER.layer,
        )}
        // The opening focus lands one tick after the face is painted (§12, D-245).
        onOpenAutoFocus={overlayOpenAutoFocus(onOpenAutoFocus, openFocusTarget)}
        ref={closeFocus.face}
        onCloseAutoFocus={closeFocus.onCloseAutoFocus}
        onEscapeKeyDown={leaveUsedEscape(onEscapeKeyDown)}
        {...props}
        {...escapeSeat.mark}
      >
        <OverlayOpenerMemory into={closeFocus.opener} />
        <SlideOverPrimitive.Close asChild>
          <OverlayEscape seat={escapeSeat.id} onEscapeKeyDown={onEscapeKeyDown} />
        </SlideOverPrimitive.Close>
        {children}
      </SlideOverPrimitive.Content>
    </SlideOverPrimitive.Portal>
  );
}

const PINNED_HEIGHT_PROPERTY = "--slide-over-pinned-height";

/**
 * Hands the height of the box the browser holds pinned to the panel's
 * scrolling area. Which of the two boxes that is stays CSS alone: the one
 * that draws no box in a shape measures zero. Rounded up — a height rounded
 * down leaves the last pixel of a focused control under the band — and never
 * more than the box: a wider clearance moves a field already in view the
 * moment it is typed into (D-334). Only the property is written; the scroll
 * position and the focus are the person's.
 */
function tellPinnedHeight(band: HTMLElement | null, pinned: HTMLElement | null): void {
  const area = band?.closest<HTMLElement>("[data-slide-over-scroll]") ?? null;
  if (band === null || pinned === null || area === null) return;
  const height = Math.ceil(
    Math.max(band.getBoundingClientRect().height, pinned.getBoundingClientRect().height),
  );
  const value = `${height}px`;
  if (area.style.getPropertyValue(PINNED_HEIGHT_PROPERTY) !== value) {
    area.style.setProperty(PINNED_HEIGHT_PROPERTY, value);
  }
}

/**
 * The notices are higher than their box and none of them holds a control, or
 * the box itself holds the focus: a browser drops the focus of an element
 * that stops being a Tab stop.
 */
function takesKeyboard(box: HTMLElement): boolean {
  return (
    document.activeElement === box ||
    (box.scrollHeight > box.clientHeight + 1 &&
      box.querySelector("a[href], button, input, select, textarea, [tabindex]") === null)
  );
}

/**
 * The seat of the notices, which a low and narrow panel folds (D-358). The
 * shapes are CSS alone (`slide-over-band-notice` in `app.css`): everywhere
 * else the notices stand whole and Details draws no box, whatever the state
 * here says. In a panel lower than 30rem whose pinned box is narrower than
 * 35rem, one line stands: the first notice cut to one line, and Details beside
 * it with the number of the others. Pressed, the notices stand whole again,
 * inside what is left of the screen under the hands, scrolled there when
 * they are higher than that — and that box takes the keyboard when no
 * notice in it holds a control, and keeps the focus it holds when a larger
 * window lets the notices fit.
 *
 * The notices are always in the page — `forceMount`, and folded by a clip
 * and never by `display: none` — so a notice is announced whole the moment
 * it enters, folded or not. This component holds the number of notices,
 * whether their box is a Tab stop, and two things more. The state of Details: it is
 * mounted with the first notice and unmounted with the last, so notices
 * always enter folded and stay open while any of them stands — until the
 * keyboard's focus arrives in the body, which folds them again and brings
 * the control it landed on into view under the lower box.
 * And where the focus goes when Details leaves under it — the panel crossed out
 * of the folded shape, or the last notice left: Close, not the page's top.
 */
function SlideOverNotice({
  children,
  close,
}: {
  children: ReactNode;
  /** Move focus to Close if the focused Details button disappears. */
  close: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useTranslation("common");
  const [open, setOpen] = useState(false);
  const [said, setSaid] = useState(1);
  const [tabStop, setTabStop] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const held = useRef(false);
  // The number of the others is read from what was drawn: a consumer hands
  // over one node, and which of its notices stand is the consumer's. So is
  // whether the opened notices are higher than their box with no control in
  // them: that box takes the keyboard itself, because nothing in it carries
  // the focus down the notices. With a control in them, Tab goes to it.
  useLayoutEffect(() => {
    const box = list.current;
    if (box === null) return;
    if (box.childElementCount !== said) setSaid(box.childElementCount);
    setTabStop(takesKeyboard(box));
  });
  useLayoutEffect(() => {
    const closeButton = close;
    return () => {
      if (held.current) closeButton.current?.focus({ preventScroll: true });
    };
  }, [close]);
  useEffect(() => {
    const button = toggle.current;
    const box = list.current;
    if (button === null || box === null || typeof ResizeObserver === "undefined") return;
    const sized = new ResizeObserver(() => {
      setTabStop(takesKeyboard(box));
    });
    sized.observe(box);
    const observer = new ResizeObserver(() => {
      if (button.getClientRects().length > 0) {
        held.current = document.activeElement === button;
        return;
      }
      if (!held.current && document.activeElement !== button) return;
      held.current = false;
      close.current?.focus({ preventScroll: true });
    });
    observer.observe(button);
    return () => {
      observer.disconnect();
      sized.disconnect();
    };
  }, [close]);
  // Opened notices may reach the screen's foot, and what the keyboard then
  // lands on in the body would be under them: the focus arriving on anything
  // of the panel outside the pinned box folds them, wherever it came from —
  // Tab on from the notices, or Shift+Tab round from Expand. The panel itself
  // taking the focus is not that: a press on a sentence or on blank ground
  // lands there. Nor is a pointer's press on a button: the box shrinking
  // under the pointer would move the button away before the press ends, so
  // only a focus the browser draws a ring for folds (the keyboard's, and a
  // field pressed to type into). Where Details draws no box there is nothing to
  // fold. The browser brings the focused control into view against the box
  // as it was — or not at all, when a script moved the focus, as the
  // dialog's own wrap from its first control to its last does — and then
  // moves the panel once more to hold what was read in place under a box
  // that shrank: where the control ends up is not its to say. So once that
  // has happened, and the lower clearance has been told, the control is
  // brought into view again, the nearest way, if it still holds the focus.
  useEffect(() => {
    const seat = toggle.current;
    const panel = seat?.closest<HTMLElement>("[data-slide-over-scroll]") ?? null;
    const pinned = seat?.closest("[data-slide-over-pinned]") ?? null;
    if (!open || panel === null || pinned === null) return;
    const fold = (event: FocusEvent) => {
      const target = event.target;
      if (!(target instanceof Element) || target === panel || pinned.contains(target)) return;
      if (seat === null || getComputedStyle(seat).display === "none") return;
      if (!target.matches(":focus-visible")) return;
      setOpen(false);
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          if (document.activeElement === target) {
            target.scrollIntoView({ block: "nearest", inline: "nearest" });
          }
        }),
      );
    };
    panel.addEventListener("focusin", fold);
    return () => panel.removeEventListener("focusin", fold);
  }, [open]);
  return (
    <Disclosure
      open={open}
      onOpenChange={setOpen}
      className="slide-over-band-notice"
      data-testid="slide-over-notice"
    >
      <DisclosureTrigger
        ref={toggle}
        className="shrink-0 whitespace-nowrap"
        data-slide-over-notice-toggle=""
        data-testid="slide-over-notice-toggle"
        onFocus={() => {
          held.current = true;
        }}
        // A blur while Details draws no box is the browser taking the focus off
        // a control that left: the focus is still owed to Close.
        onBlur={(event) => {
          if (event.currentTarget.getClientRects().length > 0) held.current = false;
        }}
      >
        {t("panel.noticeDetails")}
        {said > 1 ? (
          <span className="text-fg-faint" data-testid="slide-over-notice-more">
            {t("panel.noticeMore", { n: String(said - 1) })}
          </span>
        ) : null}
      </DisclosureTrigger>
      <DisclosureContent
        forceMount
        className={cn("flex flex-col gap-3", FOCUS_RING)}
        ref={list}
        tabIndex={open && tabStop ? 0 : undefined}
        // The focus can arrive after a measurement and before React draws it.
        // A blur does not always take it away: when the browser's window loses
        // the focus, the box is still the active element.
        onFocus={(event) => setTabStop(takesKeyboard(event.currentTarget))}
        onBlur={(event) => setTabStop(takesKeyboard(event.currentTarget))}
      >
        {children}
      </DisclosureContent>
    </Disclosure>
  );
}

/**
 * Expand has two seats where the panel walks a list: in the pinned box, and
 * under the name in what scrolls. CSS draws one of them in a shape, and the
 * other draws no box — neither Tab nor a screen reader meets it. A panel
 * that crosses the boundary between the two shapes while open takes the seat
 * away from under a focus it holds: the focus goes to the seat that is drawn
 * now, brought into view when that one scrolls, and to Close when neither is.
 */
function useExpandSeats(close: RefObject<HTMLButtonElement | null>, seated: boolean) {
  const pinned = useRef<HTMLAnchorElement>(null);
  const flowing = useRef<HTMLAnchorElement>(null);
  const held = useRef<HTMLAnchorElement | null>(null);
  useEffect(() => {
    const seats = [pinned.current, flowing.current].filter((seat) => seat !== null);
    if (!seated || seats.length < 2 || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const from = held.current;
      if (from === null || from.getClientRects().length > 0) return;
      held.current = null;
      const drawn = seats.find((seat) => seat !== from && seat.getClientRects().length > 0);
      if (drawn === undefined) close.current?.focus({ preventScroll: true });
      else drawn.focus({ preventScroll: drawn === pinned.current });
    });
    for (const seat of seats) observer.observe(seat);
    return () => observer.disconnect();
  }, [close, seated]);
  const seat = (ref: RefObject<HTMLAnchorElement | null>) => ({
    ref,
    onFocus: () => {
      held.current = ref.current;
    },
    // A blur while the seat draws no box is the browser taking the focus off
    // a link that left: the focus is still owed to the other seat.
    onBlur: (event: ReactFocusEvent<HTMLAnchorElement>) => {
      if (event.currentTarget.getClientRects().length > 0) held.current = null;
    },
  });
  return { pinned: seat(pinned), flowing: seat(flowing) };
}

/**
 * Sticky header band: pinned while the panel body scrolls, and carries the
 * dismissal so it never scrolls away. Two labelled outline buttons — Expand
 * (only with `expandHref`: the same subject on its standalone page, a
 * same-tab Link) and Close — never an icon-only control (§12). Children take
 * the name: the title, the description and what else says who the panel is
 * about. `actions` takes the panel's own hands (prev/next) and `position`
 * the words that say where in its list the panel stands.
 *
 * `notice` is the seat of what the panel has to say over content already
 * shown — a read again that failed, a send cut off, a refusal: it is drawn
 * under the rows, inside the pinned band, so it stays in view with the band
 * wherever the body is scrolled, and it is in the flow, so at the top it sits
 * above the content and covers none of it. A consumer that passes none draws
 * nothing there.
 *
 * The document order is one: the buttons, the hands, the notices, the name.
 * Tab walks Expand → Close → Previous → Next, and the heading is one element.
 * The shapes are CSS alone (`slide-over-band*` in `app.css`), so a panel
 * that crosses a boundary while open keeps its focus and its state.
 *
 * A panel at least 30rem high pins the whole band, and the band reads its OWN
 * width, never the viewport's (§12). From 35rem the name and the hands sit at
 * the left and the buttons at the top right; under it the buttons take a row
 * of their own above the name, which then uses the band's whole width, with
 * the hands under it. 35rem and not 36rem: a `max-w-xl` panel gives its band
 * 36rem less its left border, however a zoomed display rounds that border,
 * and stays in the wide shape. A child that belongs only to that wide shape
 * wears `SLIDE_OVER_HEADER_WIDE_ONLY_CLASSES`.
 *
 * Both boxes that can be the pinned one wear `sticky top-0 z-10` and the
 * band's face in words: the one that draws no box in a shape holds nothing
 * there, and the layer census reads the flow-band rank beside its `sticky`.
 *
 * A panel lower than 30rem — a phone on its side, a window zoomed to 400% —
 * pins only the buttons, the hands and the notices; the name stands under
 * them, at the head of what scrolls (D-329). A band as high as on a tall
 * screen would leave no room to read there, and one taller than the screen
 * pushes Close itself out of view.
 *
 * A panel lower than 15.5rem whose pinned box is narrower than 35rem — a
 * window zoomed to 400% on a laptop — pins one row less where it walks a
 * list (D-385): Previous, Next and Close stay, and Expand and the position stand
 * in a row under the name, scrolling with the body. Both have a second seat
 * there, after the name in the document, and CSS draws one seat of each: Tab
 * walks Close → Previous → Next → Expand in that shape. A panel with no hands has
 * one row already and keeps Expand pinned.
 */
const SLIDE_OVER_HEADER_BAND_CLASSES = "border-border-soft border-b bg-surface";
export const SLIDE_OVER_HEADER_WIDE_ONLY_CLASSES = "slide-over-band-wide-only";
const POSITION_CLASSES = "text-fg-faint text-sub";

export function SlideOverHeader({
  className,
  children,
  expandHref,
  actions,
  position,
  notice,
  ...props
}: Omit<ComponentProps<"div">, "ref"> & {
  /** Standalone page for the same subject; omitted = no Expand. */
  expandHref?: string;
  /** The panel's own hands (prev/next); pinned in every shape. */
  actions?: ReactNode;
  /** Where in its list the panel stands ("2/5"); drawn before the hands. */
  position?: string;
  /** What is said over content already shown; pinned with the band. */
  notice?: ReactNode;
}) {
  const { t } = useTranslation("common");
  const band = useRef<HTMLDivElement>(null);
  const pinned = useRef<HTMLDivElement>(null);
  const close = useRef<HTMLButtonElement>(null);
  const walks = !(actions === undefined || actions === null || actions === false);
  // What leaves the pinned box in the lowest shape, and only where the panel
  // has hands: with none the buttons are one row already.
  const flows = walks ? { "data-slide-over-flows": "" } : {};
  const expandSeats = useExpandSeats(close, walks && expandHref !== undefined);
  // Read before every paint the header takes part in, so a landing that
  // scrolls in the same commit (the job reference's jump) already finds the
  // clearance; the observer follows what changes the box without a render —
  // a notice that wraps, a window turned or zoomed across a shape's boundary.
  useLayoutEffect(() => {
    tellPinnedHeight(band.current, pinned.current);
  });
  useEffect(() => {
    const bandBox = band.current;
    const pinnedBox = pinned.current;
    if (bandBox === null || pinnedBox === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => tellPinnedHeight(bandBox, pinnedBox));
    observer.observe(bandBox);
    observer.observe(pinnedBox);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      className={cn("slide-over-band sticky top-0 z-10", SLIDE_OVER_HEADER_BAND_CLASSES, className)}
      ref={band}
      {...props}
    >
      <div className="slide-over-band-rows">
        <div
          ref={pinned}
          className={cn("slide-over-band-pinned sticky top-0 z-10", SLIDE_OVER_HEADER_BAND_CLASSES)}
          data-slide-over-pinned=""
        >
          <div className="slide-over-band-top">
            <div className="slide-over-band-buttons flex shrink-0 items-center justify-end gap-2">
              {expandHref === undefined ? null : (
                <ButtonLink
                  to={expandHref}
                  size="sm"
                  data-testid="slide-over-expand"
                  {...flows}
                  {...expandSeats.pinned}
                >
                  <ExpandIcon />
                  {t("panel.expand")}
                </ButtonLink>
              )}
              <SlideOverPrimitive.Close asChild>
                <Button ref={close} size="sm" data-testid="slide-over-close">
                  {t("ui.close")}
                </Button>
              </SlideOverPrimitive.Close>
            </div>
            {walks ? (
              <div
                className="slide-over-band-hands flex flex-wrap items-center gap-2"
                data-testid="slide-over-actions"
              >
                {position === undefined ? null : (
                  <span className={POSITION_CLASSES} data-testid="panel-position" {...flows}>
                    {position}
                  </span>
                )}
                {actions}
              </div>
            ) : null}
          </div>
          {notice === undefined || notice === null || notice === false ? null : (
            <SlideOverNotice close={close}>{notice}</SlideOverNotice>
          )}
        </div>
        <div className="slide-over-band-name flex min-w-0 flex-col gap-1">{children}</div>
        {walks && (expandHref !== undefined || position !== undefined) ? (
          <div className="slide-over-band-flow">
            <div className="slide-over-band-flow-row" data-testid="slide-over-flow">
              {position === undefined ? null : (
                <span className={POSITION_CLASSES} data-testid="slide-over-flow-position">
                  {position}
                </span>
              )}
              {expandHref === undefined ? null : (
                <ButtonLink
                  to={expandHref}
                  size="sm"
                  className="ml-auto"
                  data-testid="slide-over-flow-expand"
                  {...expandSeats.flowing}
                >
                  <ExpandIcon />
                  {t("panel.expand")}
                </ButtonLink>
              )}
            </div>
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The panel's name: the visible heading the dialog is labelled by, so it is
 * never drawn without words (§12). A panel whose subject has not answered
 * yet, could not be read or was not found says what kind of thing it opened.
 */
export function SlideOverTitle({
  className,
  ...props
}: Omit<ComponentProps<typeof SlideOverPrimitive.Title>, "children"> & {
  children: NonNullable<ReactNode>;
}) {
  return (
    <SlideOverPrimitive.Title
      className={cn("m-0 font-semibold text-fg text-title", className)}
      {...props}
    />
  );
}

export function SlideOverDescription({
  className,
  ...props
}: ComponentProps<typeof SlideOverPrimitive.Description>) {
  return (
    <SlideOverPrimitive.Description
      className={cn("m-0 text-fg-muted text-sub", className)}
      {...props}
    />
  );
}
