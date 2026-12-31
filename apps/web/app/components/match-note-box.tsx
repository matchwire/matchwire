import { INTEREST_NOTE_MAX_LENGTH } from "@matchwire/schema";
import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { isTransportFailed, sendFailedText, type TransportFailed } from "../lib/transport-failure";
import { type RewriteControl, useRewriteField } from "./rewrite-parts";
import { Button } from "./ui/button";
import { Textarea } from "./ui/input";
import { toast, UNDO_TOAST_MS } from "./ui/toast";

/**
 * The redraft action's answer — the regenerated draft, `null` when the
 * generator yielded nothing — plus the caller route's `clientAction` saying
 * the POST never reached a verdict (the candidate chat seats one).
 */
type RedraftData = { ok: true; draft: string | null } | { error: string } | TransportFailed;

/** What the draft request hands back to its button — the Draft button under the note to a company and under the chat's reply box. */
export interface RedraftControl {
  busy: boolean;
  run: () => void;
}

/**
 * The draft request (D-087, D-096, D-115): ONE fetcher posting `_action=redraft` with the
 * caller's own fields to the caller's own route; the answer replaces the box
 * with an undo back to the previous text (client-side, like the
 * profile's Rewrite — ADR-0138's destructive-edit family), an empty answer
 * leaves the box as it was, and an error or the rewrite seam's rate limit
 * reads as the error toast. The box it serves — the note to a company, the
 * chat's reply — names itself through `fields` and its two toast sentences.
 */
export function useRedraft(input: {
  /** What the redraft arm needs to find its subject (the note's `jobId`; the chat's route already names it). */
  fields: Record<string, string>;
  value: string;
  setValue: (next: string) => void;
  /** The POST target — the route whose action holds the redraft arm. */
  action: string;
  /** The box's own sentences: the replaced toast and the nothing-came-back toast. */
  toasts: { redrafted: string; empty: string };
}): RedraftControl {
  const { fields, value: note, setValue: setNote, action, toasts } = input;
  const { t } = useTranslation("common");
  const fetcher = useFetcher<RedraftData>();
  const originalRef = useRef<string | null>(null);
  const consumedRef = useRef<RedraftData | undefined>(undefined);
  useEffect(() => {
    if (
      fetcher.state === "submitting" ||
      fetcher.data === undefined ||
      fetcher.data === consumedRef.current
    )
      return;
    consumedRef.current = fetcher.data;
    const original = originalRef.current ?? "";
    originalRef.current = null;
    // A send cut off before the verdict: the shared sentence as the error
    // toast, the box as it was — the retry is the same pill again.
    if (isTransportFailed(fetcher.data)) {
      toast({ title: sendFailedText(t, fetcher.data), variant: "error" });
      return;
    }
    if ("error" in fetcher.data) {
      toast({ title: fetcher.data.error, variant: "error" });
      return;
    }
    if (fetcher.data.draft === null) {
      toast({ title: toasts.empty });
      return;
    }
    setNote(fetcher.data.draft);
    toast({
      title: toasts.redrafted,
      durationMs: UNDO_TOAST_MS,
      action: { label: t("common:action.undo"), onClick: () => setNote(original) },
    });
  }, [fetcher.state, fetcher.data, setNote, t, toasts.empty, toasts.redrafted]);
  return {
    busy: fetcher.state !== "idle",
    run: () => {
      if (fetcher.state !== "idle") return;
      originalRef.current = note;
      fetcher.submit({ ...fields, _action: "redraft" }, { method: "post", action });
    },
  };
}

/**
 * The match card's and the job page's Draft button: the note to the
 * company, found by its job. The route's action picks the scene — answering a
 * match while a card of the job stands, reaching out otherwise.
 */
export function useMatchRedraft(input: {
  jobId: string;
  note: string;
  setNote: (next: string) => void;
  /** The POST target — the route whose action holds the redraft arm. */
  action: string;
}): RedraftControl {
  const { t } = useTranslation("decisions");
  return useRedraft({
    fields: { jobId: input.jobId },
    value: input.note,
    setValue: input.setNote,
    action: input.action,
    toasts: { redrafted: t("match.draftMade"), empty: t("match.draftEmpty") },
  });
}

/**
 * The button under the text box changes with its contents (D-115, D-121).
 * An empty or whitespace-only box uses `draftLabel` and requests a draft
 * with `draft.run`. With text, it offers the profile's rewrite action.
 * Both states use the same outline pill, star and progress indicator.
 * The accessible name follows the action. Keep this switch here because
 * other fields disable `RewriteButton` when empty.
 * The caller names its own box through the draft label and its accessible
 * name: the note to a company and the chat's reply box share this one pill.
 */
export function DraftOrPolishButton({
  value,
  polish,
  draft,
  draftLabel,
  draftAriaLabel,
  testId,
}: {
  /** The box's current text — empty after trimming means "make a draft". */
  value: string;
  polish: RewriteControl;
  draft: RedraftControl;
  draftLabel: string;
  draftAriaLabel: string;
  testId: string;
}) {
  const { t } = useTranslation("rewrite");
  const drafting = value.trim() === "";
  const busy = polish.busy || draft.busy;
  return (
    <Button
      variant="outline"
      size="sm"
      className="rounded-full"
      aria-label={drafting ? draftAriaLabel : t("ariaLabel")}
      busy={busy}
      // Either request in flight holds the pill, whichever mode the box is in:
      // a draft that just landed flips the box to polish mode while its own
      // fetcher is still revalidating.
      disabled={busy || (!drafting && polish.disabled)}
      onClick={drafting ? draft.run : polish.beautify}
      data-mode={drafting ? "draft" : "polish"}
      data-testid={testId}
    >
      {/* Idle keeps the static ✦ identity; busy swaps it for Button's Spinner. */}
      {busy ? null : <span aria-hidden="true">✦</span>}
      {drafting ? draftLabel : t("button")}
    </Button>
  );
}

/**
 * The note to the company (D-087, ADR-0235 §2): the same box on the match
 * card and on the job page — a labelled textarea holding matchwire's draft
 * (or the person's own text) and ONE pill under it — Draft while
 * the box is empty, the profile's Rewrite once it holds any text (D-115;
 * the route's action picks the draft's scene: answering a match while a card
 * stands, reaching out otherwise). The box is edited in place and
 * sent by the caller's hands as it stands; nothing here persists.
 */
export function MatchNoteBox({
  jobId,
  companyName,
  note,
  setNote,
  action,
  testId,
  formId,
  sending = false,
}: {
  jobId: string;
  companyName: string;
  note: string;
  setNote: (next: string) => void;
  /** The route whose action holds `rewrite-field` (the candidate gate) and `redraft`. */
  action: string;
  testId: string;
  /** The form the box submits with (its `form=` owner) — the job page's interest hand; the card sends its fields itself. */
  formId?: string;
  /** The caller's send carrying the box as it stands is on its way: the box reads only meanwhile. */
  sending?: boolean;
}) {
  const { t } = useTranslation("decisions");
  const rewrite = useRewriteField({
    field: "interest.note",
    value: note,
    onReplace: setNote,
    action,
  });
  const regenerate = useMatchRedraft({ jobId, note, setNote, action });
  const noteId = `${testId}-note`;
  const busy = rewrite.busy || regenerate.busy;
  return (
    <div>
      <label htmlFor={noteId} className="mt-3 mb-1 block text-fg-muted text-sub">
        {t("match.noteLabel")}
      </label>
      <Textarea
        id={noteId}
        name="note"
        {...(formId !== undefined && { form: formId })}
        rows={3}
        value={note}
        readOnly={busy || sending}
        maxLength={INTEREST_NOTE_MAX_LENGTH}
        onChange={(event) => setNote(event.target.value)}
        aria-label={t("match.noteAria", { companyName })}
        data-testid={noteId}
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <DraftOrPolishButton
          value={note}
          polish={rewrite}
          draft={regenerate}
          draftLabel={t("match.makeDraft")}
          draftAriaLabel={t("match.makeDraftAria", { companyName })}
          testId={`${testId}-polish`}
        />
      </div>
    </div>
  );
}
