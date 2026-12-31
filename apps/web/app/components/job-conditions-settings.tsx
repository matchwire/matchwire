import {
  type JobConditionClassification,
  splitPrivateConditionInput,
  STRING_SHORT_MAX_LENGTH,
} from "@matchwire/schema";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { isImeCommitEnter } from "./search/ime-guard";
import { LIST_FRAME_PROPS, watchAnswerPressed } from "./ui/answer-leave-focus";
import { Banner } from "./ui/banner";
import { Button } from "./ui/button";
import { Chip } from "./ui/chip";
import { Input } from "./ui/input";
import { SECTION_HEADING_CLASSES } from "./ui/section-heading";
import { Switch } from "./ui/switch";
import { toast, UNDO_TOAST_MS } from "./ui/toast";
import { usePressedHand } from "../lib/use-in-page-save";
import { useSendFailedInPlace } from "../lib/use-send-failed";
import { useSendQueue } from "../lib/use-send-queue";

/**
 * The job's registered-conditions row list (D-067) — the employer-side mirror of the candidate's
 * `PrivateConditionsSettings`, part for part: one row = one condition, classified at save time by the
 * compile lane, showing exactly three facts — the original text, the classification (as the excluded tag +
 * one fixed note), and the switch state on `auto` rows. The compiled rule is
 * deliberately NEVER rendered, and no AI-generated prose reaches this surface — every string is catalog
 * copy. The rows live outside the posting: the section says so in one sentence and nothing here reaches a
 * candidate-facing projection.
 *
 * Feedback rides the brief page's machinery: add/toggle toast under the section's own dedupe key; deletion
 * is the profile entry-deletion mechanism (ADR-0138) — optimistic hide, the deleted toast with Undo, and
 * an undo that restores the CLASSIFIED snapshot byte-identical (no LLM re-run). A delete pressed while
 * another is out hides its row at once and goes out after it; a refusal sends none of the waiting ones,
 * puts every hidden row back and is said once. The section is a named list frame, so the focus a deleted
 * row takes with it lands on the section (D-376). The snapshot travels with the signature the server
 * minted for it; both are transport plumbing, nothing from them is displayed.
 */

/** The three facts the surface renders. */
export interface JobConditionRowView {
  id: string;
  text: string;
  classification: JobConditionClassification;
  enabled: boolean;
}

/** A pressed delete: the row, and its text for the toast that names it. */
interface PendingDelete {
  id: string;
  label: string;
}

type MutationData =
  | { error: string }
  | { ok: true; saved: string; snapshot?: unknown; signature?: string; enabled?: boolean };

/** The fixed per-classification note — literal keys so the extractor sees every arm. */
function classificationNote(
  t: (key: string) => string,
  classification: JobConditionClassification,
): string | null {
  switch (classification) {
    case "auto":
      return null;
    case "protected":
      return t("jobs:conditions.note.protected");
    case "unsupported":
      return t("jobs:conditions.note.unsupported");
    case "subjective":
      return t("jobs:conditions.note.subjective");
    case "ambiguous":
      return t("jobs:conditions.note.ambiguous");
  }
}

export interface JobConditionsSettingsProps {
  rows: readonly JobConditionRowView[];
}

export function JobConditionsSettings({ rows }: JobConditionsSettingsProps) {
  const { t } = useTranslation(["jobs", "common"]);
  const addFetcher = useFetcher<MutationData>();
  const toggleFetcher = useFetcher<MutationData>();
  // The row whose switch was pressed: that switch alone keeps the focus
  // through the send, and the other rows' switches sit it out.
  const toggledRow = usePressedHand(toggleFetcher.state !== "idle");
  const deleteFetcher = useFetcher<MutationData>();
  const undoFetcher = useFetcher<MutationData>();
  // A cut-off delete or undo speaks in this section's own error toast (its
  // refusals' channel), so the page's Banner leaves those two out (D-248).
  useSendFailedInPlace(deleteFetcher.data);
  useSendFailedInPlace(undoFetcher.data);

  const headingId = useId();
  const [input, setInput] = useState("");
  const lastCompositionEnd = useRef<number | null>(null);
  /** Optimistically hidden row ids — cleared on failure (the row reappears honestly). */
  const [hiddenIds, setHiddenIds] = useState<ReadonlySet<string>>(new Set());
  const consumedAdd = useRef<MutationData | null>(null);
  const consumedToggle = useRef<MutationData | null>(null);
  const consumedUndo = useRef<MutationData | null>(null);

  // Split on Japanese full stops or newlines like the server. Check the longest fragment because
  // that is what the row contract bounds (a two-sentence paste is two rows, each with its own ceiling).
  const fragments = splitPrivateConditionInput(input);
  const longestFragment = fragments.reduce((max, fragment) => Math.max(max, fragment.length), 0);
  const remainingChars = STRING_SHORT_MAX_LENGTH - longestFragment;
  const over = remainingChars < 0;
  const busy = addFetcher.state !== "idle";

  const submitAdd = () => {
    const cannotAddCondition = busy || over || fragments.length === 0;
    if (cannotAddCondition) return;
    addFetcher.submit({ _action: "add-job-condition", input }, { method: "post" });
  };

  // One completion toast per response object; the section-wide dedupe key keeps it to one visible toast.
  useEffect(() => {
    if (
      addFetcher.state !== "idle" ||
      addFetcher.data === undefined ||
      consumedAdd.current === addFetcher.data
    )
      return;
    consumedAdd.current = addFetcher.data;
    if ("ok" in addFetcher.data) {
      setInput("");
      toast({
        title: t("jobs:conditions.toast.saved"),
        dedupeKey: "job-conditions-saved",
      });
    }
  }, [addFetcher.state, addFetcher.data, t]);

  useEffect(() => {
    if (
      toggleFetcher.state !== "idle" ||
      toggleFetcher.data === undefined ||
      consumedToggle.current === toggleFetcher.data
    )
      return;
    consumedToggle.current = toggleFetcher.data;
    if ("ok" in toggleFetcher.data) {
      toast({
        title: t("jobs:conditions.toast.saved"),
        dedupeKey: "job-conditions-saved",
      });
    }
  }, [toggleFetcher.state, toggleFetcher.data, t]);

  useEffect(() => {
    if (
      undoFetcher.state !== "idle" ||
      undoFetcher.data === undefined ||
      consumedUndo.current === undoFetcher.data
    )
      return;
    consumedUndo.current = undoFetcher.data;
    if ("ok" in undoFetcher.data) {
      toast({ title: t("jobs:conditions.toast.undone") });
    } else {
      toast({ title: t("jobs:conditions.toast.undoFailed"), variant: "error" });
    }
  }, [undoFetcher.state, undoFetcher.data, t]);

  // One delete out at a time; a press while one is out hides its row at once and waits its turn.
  const deletes = useSendQueue<PendingDelete, MutationData>(
    deleteFetcher,
    (pending) =>
      deleteFetcher.submit(
        { _action: "delete-job-condition", rowId: pending.id },
        { method: "post" },
      ),
    (finished, answer, behind) => {
      if ("ok" in answer) {
        const { snapshot, signature } = answer;
        toast({
          title: t("jobs:conditions.toast.deleted", { label: finished.label }),
          durationMs: UNDO_TOAST_MS,
          action: {
            label: t("common:action.undo"),
            onClick: () => {
              undoFetcher.submit(
                {
                  _action: "restore-job-condition",
                  snapshot: JSON.stringify(snapshot),
                  signature: signature ?? "",
                },
                { method: "post" },
              );
            },
          },
        });
        return "next";
      }
      // The deletes waiting behind a refusal are not sent: every hidden row
      // reappears honestly, and the failure is said once.
      setHiddenIds((previous) => {
        const next = new Set(previous);
        for (const pending of [finished, ...behind]) next.delete(pending.id);
        return next;
      });
      toast({ title: t("jobs:conditions.toast.deleteFailed"), variant: "error" });
      return "drop";
    },
  );

  const requestDelete = (row: JobConditionRowView) => {
    if (hiddenIds.has(row.id)) return;
    // The row leaves with the pressed hand; the section takes the focus it held.
    watchAnswerPressed();
    setHiddenIds((previous) => new Set(previous).add(row.id));
    deletes.press({ id: row.id, label: row.text });
  };

  const errorText =
    addFetcher.data !== undefined && "error" in addFetcher.data
      ? addFetcher.data.error
      : toggleFetcher.data !== undefined && "error" in toggleFetcher.data
        ? toggleFetcher.data.error
        : null;

  const visibleRows = rows.filter((row) => !hiddenIds.has(row.id));

  return (
    <section
      {...LIST_FRAME_PROPS}
      aria-labelledby={headingId}
      className="rounded-card border border-border-soft bg-surface p-5 shadow-card outline-none"
      data-testid="job-conditions-section"
    >
      <h2 id={headingId} className={SECTION_HEADING_CLASSES}>
        {t("jobs:conditions.heading")}
      </h2>
      <p className="m-0 mb-2.5 text-fg-muted text-sub" data-testid="job-conditions-privacy-note">
        {t("jobs:conditions.description")}
      </p>
      {errorText !== null ? (
        <Banner variant="error" className="mb-2.5" data-testid="job-conditions-error">
          {errorText}
        </Banner>
      ) : null}
      <form
        method="post"
        className="flex flex-col gap-1"
        onSubmit={(event) => {
          event.preventDefault();
          submitAdd();
        }}
      >
        <input type="hidden" name="_action" value="add-job-condition" />
        <div className="flex items-center gap-2">
          <Input
            name="input"
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onCompositionEnd={() => {
              lastCompositionEnd.current = Date.now();
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              if (
                isImeCommitEnter(
                  {
                    key: event.key,
                    isComposing: event.nativeEvent.isComposing,
                    keyCode: event.nativeEvent.keyCode,
                    at: Date.now(),
                  },
                  lastCompositionEnd.current,
                )
              ) {
                return;
              }
              submitAdd();
            }}
            aria-label={t("jobs:conditions.inputLabel")}
            placeholder={t("jobs:conditions.placeholder")}
            aria-describedby="job-conditions-remaining"
            className="min-w-0 flex-1"
            data-testid="job-conditions-input"
          />
          <Button
            type="submit"
            variant="solid"
            size="control"
            disabled={busy || over}
            busy={busy}
            data-testid="job-conditions-add"
          >
            {t("jobs:conditions.add")}
          </Button>
        </div>
        <span
          id="job-conditions-remaining"
          className={over ? "block text-error-text text-sub" : "block text-fg-faint text-sub"}
          data-testid="job-conditions-remaining"
        >
          {over
            ? t("jobs:conditions.summaryOver", { over: -remainingChars })
            : t("jobs:conditions.summaryRemaining", { remaining: remainingChars })}
        </span>
      </form>
      {visibleRows.length > 0 ? (
        <ul className="m-0 mt-2.5 flex list-none flex-col p-0" data-testid="job-conditions-rows">
          {visibleRows.map((row) => {
            const note = classificationNote(t, row.classification);
            const excluded = row.classification !== "auto";
            const paused = !excluded && !row.enabled;
            return (
              <li
                key={row.id}
                className="border-border-soft border-t py-2 first:border-t-0"
                data-testid="job-condition-row"
              >
                {/* The meta (tag or switch, delete) wraps under the text on narrow widths instead of
                  squeezing it to a column of single characters: the text asks for 192px, the row
                  wraps when that is not left, and a row narrower than that shrinks the text to
                  its own width. */}
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={
                      paused
                        ? "min-w-0 flex-1 basis-48 break-words text-body text-fg-faint"
                        : "min-w-0 flex-1 basis-48 break-words text-body text-fg"
                    }
                    data-testid="job-condition-text"
                  >
                    {row.text}
                  </span>
                  {excluded ? (
                    <Chip tier="quiet" data-testid="job-condition-excluded-tag">
                      {t("jobs:conditions.excludedTag")}
                    </Chip>
                  ) : (
                    <Switch
                      checked={row.enabled}
                      busy={toggledRow.pressed === row.id}
                      disabled={toggleFetcher.state !== "idle"}
                      aria-label={t("jobs:conditions.switchLabel")}
                      onClick={() => {
                        toggledRow.press(row.id);
                        toggleFetcher.submit(
                          {
                            _action: "toggle-job-condition",
                            rowId: row.id,
                            enabled: row.enabled ? "0" : "1",
                          },
                          { method: "post" },
                        );
                      }}
                      data-testid="job-condition-switch"
                    />
                  )}
                  <Button
                    size="sm"
                    onClick={() => requestDelete(row)}
                    data-testid="job-condition-delete"
                  >
                    {t("common:action.delete")}
                  </Button>
                </div>
                {note !== null ? (
                  <p className="m-0 mt-1 text-fg-muted text-sub" data-testid="job-condition-note">
                    {note}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
