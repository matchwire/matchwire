import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { Button } from "./button";
import { cn } from "./cn";
import { toast, UNDO_TOAST_MS } from "./toast";

/** The job page's interest action answer — the star reads only the verb and the error. */
type StarData = { ok: true; verb: string } | { error: string };

/**
 * The private mark Save as a star with its word (D-153, D-055): an
 * outline star and Save when unset, a star filled in the star colour
 * and Unsave when set, plus one line saying it reaches nobody. The
 * button names the NEXT operation rather than toggling a fixed name, so it
 * carries no `aria-pressed`: the state is said by the word, the fill and
 * `data-saved`. It stands at the right end of the row that holds the job's
 * name — the search list's heading row (D-105), the match card's heading
 * row, the job page's title row — and never in the row of hands. The mark
 * writes through the job page's own action (`saved` / `dismissed`, the
 * latest-wins weak verb), so every face keeps one state, and the toasts are
 * the page’s. Saving confirms the job was saved. Removing it offers
 * the undo that re-stars (ADR-0138 rule 2).
 *
 * Two properties of the part, not of any face: the hit target is 44 high on a
 * coarse pointer and as wide as its star and word (the `Button` face's
 * `.coarse-hit-height`, D-296), and every press turns the star at once, even
 * while a write and its re-read are in flight (`aria-busy`, D-388): such a
 * press sends nothing, and once the write settles the star writes the face
 * it is showing — once, and only when the re-read record differs — so a run
 * of presses leaves the last visible state, and a same-tick double press
 * never appends the same intent twice. The colour token
 * `text-star` (2.3:1 on white) paints the star figure alone; the word keeps
 * the face's `text-fg` (design README §12).
 */
export function StarMark({
  jobId,
  saved,
  testId,
  className,
}: {
  jobId: string;
  saved: boolean;
  testId: string;
  className?: string;
}) {
  const { t } = useTranslation("search");
  const fetcher = useFetcher<StarData>();
  const consumedRef = useRef<StarData | undefined>(undefined);
  // A write in flight, remembering the answer the fetcher showed at the
  // press: over when the fetcher is idle with a DIFFERENT answer (every
  // response decodes a fresh object). `fetcher.state` alone lags one render,
  // so a same-tick double press would pass it twice — and the `submitting`
  // and `loading` renders can both be skipped when the answer lands before
  // React commits the send, so neither is a step of the write.
  const inFlightRef = useRef<{ before: StarData | undefined } | null>(null);
  // The toast's undo can outlive the star: on the interests tab the dismissed
  // row leaves with the revalidation and this component unmounts while the
  // fetcher is still "loading", so the idle reset never runs. The undo is a
  // deliberate second write after the first has answered, and the router
  // still runs a fetcher whose owner is gone (the action lands and the
  // loaders revalidate) — so it writes at once and is never held. What an
  // unmounted star cannot do is toast the answer: the row coming back is
  // that undo's whole feedback. A press held at that moment is lost with the
  // star; the toast's undo stays the way back.
  // The optimistic face while the write is in flight; the loader's own value
  // takes over once the revalidation lands.
  const [optimistic, setOptimistic] = useState<boolean | null>(null);
  // The same face without waiting for a render: a same-tick second press
  // must turn the star from the face the first press left, not from the
  // render both clicks were dispatched against.
  const faceRef = useRef<boolean | null>(null);
  // A press landed while a write was in flight. It sent nothing; the face it
  // left is written once that write settles, if the re-read record differs.
  const heldRef = useRef(false);
  const pressed = optimistic ?? saved;

  const showFace = useCallback((face: boolean | null): void => {
    faceRef.current = face;
    setOptimistic(face);
  }, []);

  const write = useCallback(
    (kind: "saved" | "dismissed"): void => {
      inFlightRef.current = { before: fetcher.data };
      showFace(kind === "saved");
      fetcher.submit(
        { _action: "record-interest", kind },
        { method: "post", action: `/search/${jobId}` },
      );
    },
    [fetcher.submit, fetcher.data, jobId, showFace],
  );

  const press = (): void => {
    const next = !(faceRef.current ?? saved);
    if (inFlightRef.current === null) {
      write(next ? "saved" : "dismissed");
      return;
    }
    heldRef.current = true;
    showFace(next);
  };

  const undo = useCallback((): void => {
    heldRef.current = false;
    write("saved");
  }, [write]);

  // The optimistic face stands until the loader's own value is back (idle
  // with this write's answer): dropping it at the response would show the
  // stale mark for one paint. A press held meanwhile is written now, once,
  // when the face it left differs from the re-read record — an even run of
  // presses writes nothing, and a failed first write is compared the same way.
  useEffect(() => {
    const isWriteInFlight =
      fetcher.state !== "idle" ||
      (inFlightRef.current !== null && fetcher.data === inFlightRef.current.before);
    if (isWriteInFlight) return;
    inFlightRef.current = null;
    const held = heldRef.current;
    heldRef.current = false;
    const face = faceRef.current;
    if (held && face !== null && face !== saved) {
      write(face ? "saved" : "dismissed");
      return;
    }
    showFace(null);
  }, [fetcher.state, fetcher.data, saved, write, showFace]);

  useEffect(() => {
    if (
      fetcher.state === "submitting" ||
      fetcher.data === undefined ||
      fetcher.data === consumedRef.current
    )
      return;
    consumedRef.current = fetcher.data;
    if ("error" in fetcher.data) {
      toast({ title: fetcher.data.error, variant: "error" });
      return;
    }
    if (fetcher.data.verb === "saved") {
      toast({ title: t("job.savedToast"), dedupeKey: `star-${jobId}` });
    } else if (fetcher.data.verb === "dismissed") {
      toast({
        title: t("job.unsavedToast"),
        dedupeKey: `star-${jobId}`,
        durationMs: UNDO_TOAST_MS,
        action: { label: t("common:action.undo"), onClick: undo },
      });
    }
  }, [fetcher.state, fetcher.data, jobId, undo, t]);

  const noteId = `${testId}-note`;
  return (
    <span className={cn("inline-flex items-center", className)}>
      {/* `aria-busy` is set here rather than through the face's `busy` prop:
          that prop draws a spinner, and the face of a write in flight is the
          optimistic star. */}
      <Button
        variant="ghost"
        size="sm"
        aria-label={pressed ? t("job.unsave") : t("job.save")}
        aria-describedby={noteId}
        aria-busy={fetcher.state !== "idle" ? "true" : undefined}
        title={t("job.starNote")}
        onClick={press}
        data-testid={testId}
        data-saved={pressed ? "true" : "false"}
      >
        {/* An inline path, never a text glyph: the glyph's fallback font
            loads at its own pace and moved the whole line between VRT runs. */}
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          width="1em"
          height="1em"
          className={cn("block text-title", pressed ? "text-star" : "text-fg-faint")}
          fill={pressed ? "currentColor" : "none"}
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinejoin="round"
        >
          <path d="M12 2.5l2.94 6.26 6.86.82-5.07 4.7 1.33 6.78L12 17.7l-6.06 3.36 1.33-6.78-5.07-4.7 6.86-.82z" />
        </svg>
        {pressed ? t("job.unsaveLabel") : t("job.save")}
      </Button>
      <span id={noteId} className="sr-only">
        {t("job.starNote")}
      </span>
    </span>
  );
}
