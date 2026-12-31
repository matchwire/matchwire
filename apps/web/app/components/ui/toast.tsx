import { Toast as ToastPrimitive } from "radix-ui";
import { useContext, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { UNSAFE_DataRouterContext, useFetchers, useNavigation, useRevalidator } from "react-router";
import { CloseButton } from "./close-button";
import { cn, FOCUS_RING } from "./cn";
import { CheckIcon } from "./icons";
import { LAYER } from "./layers";
import { NOTICE_AFTER_CLOSE_MS, overlayFaceIsOpen, overlayIsClosing } from "./overlay-closing";
import { handEscapeToOverlay } from "./overlay-escape";
import { pageIsLoading, SENTENCE_WAITS_AT_MOST_MS, settleQueue } from "./page-settle";

/**
 * Radix Toast backed by a module-level store. `toast()` and `useToast()` can
 * fire anywhere; the root's sole `<Toaster />` renders entries with Radix
 * dismissal and, with no face about, Radix's own live region. A toast born
 * under a face or as one closes is told from one standing live region, once
 * the page has settled (D-440). Success only confirms completion. No amber variant exists, and every semantic face
 * includes matching text plus a shape or icon.
 */

export type ToastVariant = "default" | "success" | "error";

/**
 * The ONE undo window (docs/decisions/0138 rule 1): every undo toast passes
 * this as `durationMs`; a sweep keeps duration literals out of app sources
 * outside components/ui/. Long enough for a screen reader to speak the whole
 * sentence, undo last, after the focus it reads first, and leave time to reach
 * the toast, where Radix stops the clock (the length rests on the VoiceOver
 * walk).
 */
export const UNDO_TOAST_MS = 20_000;

export type ToastOptions = {
  title: string;
  description?: string;
  variant?: ToastVariant;
  /**
   * Optional action that closes the toast. Undo actions use `UNDO_TOAST_MS`;
   * Radix pauses the timer while the viewport is hovered or holds focus.
   */
  action?: { label: string; onClick: () => void };
  /** Per-toast duration override; the provider defaults to four seconds. */
  durationMs?: number;
  /**
   * Replaces an existing toast with the same key so repeated save completions
   * do not stack. A new ID also restarts Radix's display timer.
   */
  dedupeKey?: string;
};

type ToastEntry = Required<Pick<ToastOptions, "title">> & ToastOptions & { id: number };

const EMPTY: readonly ToastEntry[] = [];
let entries: readonly ToastEntry[] = EMPTY;
let nextId = 1;
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

/**
 * Pure append with dedupe (exported for tests — the store itself is
 * module-level): an entry with a `dedupeKey` replaces any live entry
 * carrying the same key; keyless entries always stack.
 */
export function appendToastEntry(
  current: readonly ToastEntry[],
  entry: ToastEntry,
): readonly ToastEntry[] {
  const kept =
    entry.dedupeKey === undefined
      ? current
      : current.filter((existing) => existing.dedupeKey !== entry.dedupeKey);
  return [...kept, entry];
}

/**
 * What the standing live region holds: one sentence per toast, each a new
 * child, so the same sentence twice is still an addition a screen reader
 * speaks. A sentence leaves after a second; the reader has taken it by then.
 */
const EMPTY_SENTENCES: readonly ToastEntry[] = [];
let sentences: readonly ToastEntry[] = EMPTY_SENTENCES;
const SENTENCE_STAYS_MS = 1000;

/** One write for the whole batch; a toast already gone says nothing. */
function say(batch: readonly ToastEntry[]): void {
  const live = batch.filter((entry) => entries.includes(entry));
  if (live.length === 0) return;
  sentences = [...sentences, ...live];
  setTimeout(() => {
    sentences = sentences.filter((entry) => !live.includes(entry));
    emit();
  }, SENTENCE_STAYS_MS);
}

/**
 * The sentences waiting for the page to settle (`page-settle.ts`, D-440):
 * the box is never held back, only its sentence. A toast born under an open
 * face is one the face may be about to close on, a render later, and waits
 * `NOTICE_AFTER_CLOSE_MS` for that close to begin.
 */
const held = settleQueue<ToastEntry>((due) => {
  say(due);
  emit();
});

/**
 * Whether a navigation, a revalidation or a fetcher is in flight: what an
 * action's toast is born into, before the reloaded page lands.
 */
function LoadWatch(): null {
  const navigation = useNavigation();
  const revalidator = useRevalidator();
  const fetchers = useFetchers();
  const busy =
    navigation.state !== "idle" ||
    revalidator.state !== "idle" ||
    fetchers.some((fetcher) => fetcher.state !== "idle");
  useLayoutEffect(() => pageIsLoading(busy), [busy]);
  useLayoutEffect(() => () => pageIsLoading(false), []);
  return null;
}

/**
 * Whose telling a toast gets. With no face about, Radix tells it, at once,
 * through a region it makes for that toast. A toast born under a face, or as
 * one closes, is told from the standing region instead, and Radix's region
 * goes to a node that is never on the page — for as long as Radix keeps the
 * region of the last such toast, and a little over. A toast born inside that
 * time takes the standing region too, with or without a face: Radix has one
 * place for its regions, not one per toast.
 */
let radixIsUnheard = false;
let radixHeardAgain: ReturnType<typeof setTimeout> | undefined;
const RADIX_UNHEARD_MS = 1500;

function keepRadixUnheard(): void {
  radixIsUnheard = true;
  clearTimeout(radixHeardAgain);
  radixHeardAgain = setTimeout(() => {
    radixIsUnheard = false;
    emit();
  }, RADIX_UNHEARD_MS);
}

/** Fire a toast from anywhere (module-level — no provider prop-drilling). */
export function toast(options: ToastOptions): void {
  const entry = { ...options, id: nextId++ };
  entries = appendToastEntry(entries, entry);
  if (overlayFaceIsOpen() || overlayIsClosing() || radixIsUnheard) {
    const now = Date.now();
    keepRadixUnheard();
    held.hold(
      entry,
      overlayFaceIsOpen() ? now + NOTICE_AFTER_CLOSE_MS : now,
      now + SENTENCE_WAITS_AT_MOST_MS,
    );
  }
  emit();
}

/** Hook face of the same store, for call sites that prefer hooks. */
export function useToast(): { toast: typeof toast } {
  return { toast };
}

function dismiss(id: number): void {
  entries = entries.filter((entry) => entry.id !== id);
  sentences = sentences.filter((entry) => entry.id !== id);
  emit();
}

/**
 * Raised by the Escape the newest toast hands to the face under it
 * (`overlay-escape.ts`), and lowered by the close Radix asks for in the same
 * call: that close is the key's and is not carried out. The toast stays, and
 * its timer, which Radix never touched, runs on to its own end. A key
 * something has already prevented makes Radix ask for nothing, so it raises
 * nothing — a raised hand nobody lowers would decline the next real close.
 */
let escapeHandedToFace = false;

function holdThroughEscape(event: KeyboardEvent): void {
  if (!event.defaultPrevented && handEscapeToOverlay(event)) escapeHandedToFace = true;
}

/** The close Radix asks for: declined once when the key was the face's. */
function closeUnlessHanded(id: number): void {
  if (escapeHandedToFace) {
    escapeHandedToFace = false;
    return;
  }
  dismiss(id);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot(): readonly ToastEntry[] {
  return entries;
}

function getServerSnapshot(): readonly ToastEntry[] {
  return EMPTY;
}

function getSentences(): readonly ToastEntry[] {
  return sentences;
}

function getRadixIsUnheard(): boolean {
  return radixIsUnheard;
}

function getServerRadixIsUnheard(): boolean {
  return false;
}

function getServerSentences(): readonly ToastEntry[] {
  return EMPTY_SENTENCES;
}

/** §4 semantic faces — measured *-text on *-tint pairs only. */
export const TOAST_VARIANT_CLASSES: Record<ToastVariant, string> = {
  default: "border-border bg-surface text-fg",
  success: "border-success-text bg-success-tint text-success-text",
  error: "border-error-text bg-error-tint text-error-text",
};

function VariantMarker({ variant }: { variant: ToastVariant }) {
  if (variant === "success") return <CheckIcon className="mt-0.5 shrink-0" />;
  if (variant === "error") {
    return (
      <span aria-hidden="true" className="mt-1.5 size-2 shrink-0 rounded-full bg-error-text" />
    );
  }
  return null;
}

/** Mounted once in the root Layout — every route fires into it. */
export function Toaster() {
  const { t } = useTranslation("common");
  const items = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const told = useSyncExternalStore(subscribe, getSentences, getServerSentences);
  const quiet = useSyncExternalStore(subscribe, getRadixIsUnheard, getServerRadixIsUnheard);
  // Radix makes a new live region for each toast and fills it two frames
  // later. As a face closes, a screen reader told of that region and of the
  // focus the face hands back speaks the focus alone; so for those toasts
  // Radix's region goes to a node that is never on the page, and the
  // standing region below does the telling.
  const [unheard] = useState(() =>
    typeof document === "undefined" ? null : document.createElement("div"),
  );
  // The load hooks need a data router; a Toaster drawn outside one tells by
  // focus alone.
  const routed = useContext(UNSAFE_DataRouterContext) !== null;
  return (
    <ToastPrimitive.Provider
      label={t("ui.notifications")}
      duration={4000}
      announcerContainer={quiet ? (unheard ?? undefined) : undefined}
    >
      {/*
       * On the page before any toast and never replaced: a region that is
       * already there when its words arrive is told as changed. `aria-live`
       * is spelled out because an open modal hides what is outside it and
       * spares the elements that carry that attribute.
       */}
      {routed ? <LoadWatch /> : null}
      <div role="status" aria-live="assertive" className="sr-only" data-testid="toast-announcer">
        {told.map((entry) => (
          <span key={entry.id}>
            {t("ui.notifications")} {entry.title}
            {entry.description}
            {entry.action?.label}
          </span>
        ))}
      </div>
      {items.map((entry) => (
        <ToastPrimitive.Root
          key={entry.id}
          data-testid="toast"
          data-variant={entry.variant ?? "default"}
          duration={entry.durationMs}
          // Open for as long as the entry lives: the store is what closes a
          // toast, so a close Radix asks for can be declined.
          open
          onEscapeKeyDown={holdThroughEscape}
          onOpenChange={(open) => {
            if (!open) closeUnlessHanded(entry.id);
          }}
          // No pointer-events utility here: the root is a Radix
          // DismissableLayer and writes its own inline `auto` over a modal
          // layer's body `none` (and `none` under a layer opened later). The
          // viewport is that layer's Branch, so a press here never counts as
          // an outside press on the layer underneath (D-240).
          className={cn(
            "flex items-start gap-2 rounded-input border p-4",
            TOAST_VARIANT_CLASSES[entry.variant ?? "default"],
          )}
        >
          <VariantMarker variant={entry.variant ?? "default"} />
          <div className="min-w-0 flex-1" data-testid="toast-body">
            <ToastPrimitive.Title className="font-semibold text-body">
              {entry.title}
            </ToastPrimitive.Title>
            {entry.description !== undefined ? (
              <ToastPrimitive.Description className="mt-0.5 text-sub">
                {entry.description}
              </ToastPrimitive.Description>
            ) : null}
            {entry.action !== undefined ? (
              <ToastPrimitive.Action asChild altText={entry.action.label}>
                <button
                  type="button"
                  data-testid="toast-action"
                  onClick={entry.action.onClick}
                  className={cn(
                    "coarse-hit-target mt-2 inline-flex cursor-pointer items-center justify-center rounded-input border border-border bg-surface px-2.5 py-1 text-fg text-meta hover:bg-ink-tint",
                    FOCUS_RING,
                  )}
                >
                  {entry.action.label}
                </button>
              </ToastPrimitive.Action>
            ) : null}
          </div>
          {/*
           * The one close (D-237) at the row's end, in the variant's text
           * colour; the title wraps in the width it leaves. Its Button
           * padding is pulled back by the same amount so the word sits on
           * the title's line and the control's right edge on the toast's
           * padding edge — the box itself keeps its full size.
           */}
          <ToastPrimitive.Close asChild>
            <CloseButton data-testid="toast-close" className="-my-1.5 -mr-3.5 text-current" />
          </ToastPrimitive.Close>
        </ToastPrimitive.Root>
      ))}
      {/*
       * The layer comes LAST, as in every other face: tailwind-merge keeps
       * the later z utility, so nothing composed before it can move the
       * viewport off the toast layer (D-240).
       *
       * Stretched between both 16px insets and capped at 320px: where the
       * cap binds, the auto left margin takes the rest and the box sits at
       * the right; where 320px does not fit, the box is the width the insets
       * leave, 16px inside BOTH edges (D-280). A fixed width here pushed the
       * left edge off a narrow screen.
       */}
      <ToastPrimitive.Viewport
        label={t("ui.notifications")}
        className={cn(
          "fixed right-4 bottom-4 left-4 ml-auto flex max-w-80 flex-col gap-2",
          FOCUS_RING,
          LAYER.toast,
        )}
      />
    </ToastPrimitive.Provider>
  );
}
