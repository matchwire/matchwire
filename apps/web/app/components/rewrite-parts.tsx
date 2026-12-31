import {
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import type { TFunction } from "i18next";
import { isTransportFailed, sendFailedText, type TransportFailed } from "../lib/transport-failure";
import { useSendFailedInPlace } from "../lib/use-send-failed";
import { isImeCommitEnter } from "./search/ime-guard";
import { Button } from "./ui/button";
import { cn, FOCUS_RING } from "./ui/cn";
import { Field } from "./ui/field";
import { Input } from "./ui/input";
import { toast, UNDO_TOAST_MS } from "./ui/toast";

/**
 * Shared beautify and instructed-rewrite controls for both realms. A dedicated
 * non-navigating fetcher posts to the caller's realm-gated route (ADR-0098).
 * Results are consumed during loading before revalidation can unmount the
 * caller, and update client state only. Normal save paths own persistence;
 * therefore undo is also client-only. Copy lives in the shared `rewrite` namespace.
 */

export type RewriteData =
  | { ok: true; text: string }
  | { ok: true; factNeeded: true; question: string }
  | { error: string }
  // The caller's route may seat a `clientAction` that answers a cut-off POST
  // with this shape instead of the boundary (the candidate chat).
  | TransportFailed;

/**
 * Pure result handler: unchanged text reports no improvement; changed text
 * replaces client state and offers an undo to the submitted value;
 * errors leave the value untouched, and so does a send that never reached the
 * server's verdict (said as the shared sentence — the retry is the same pill
 * again). Translation keys carry an explicit namespace.
 *
 * Draft mode suppresses apply/undo feedback because the caller renders the
 * pending draft. A `fact_needed` result invokes the supplied handler or appears
 * as a non-error toast, so refusal to invent facts is never silent.
 */
export function applyRewriteOutcome(args: {
  data: RewriteData;
  original: string;
  onReplace: (next: string) => void;
  t: TFunction;
  mode?: "replace" | "draft";
  onFactNeeded?: (question: string) => void;
}): void {
  const { data, original, onReplace, t, mode = "replace", onFactNeeded } = args;
  if (isTransportFailed(data)) {
    toast({ title: sendFailedText(t, data), variant: "error" });
    return;
  }
  if ("ok" in data) {
    if ("factNeeded" in data) {
      if (onFactNeeded !== undefined) onFactNeeded(data.question);
      else toast({ title: data.question });
      return;
    }
    if (data.text === original) {
      toast({ title: t("rewrite:noChange") });
      return;
    }
    onReplace(data.text);
    if (mode === "draft") return;
    toast({
      title: t("rewrite:applied"),
      durationMs: UNDO_TOAST_MS,
      action: { label: t("common:action.undo"), onClick: () => onReplace(original) },
    });
    return;
  }
  toast({ title: data.error, variant: "error" });
}

export type RewriteControl = {
  /** Request in flight — the button shows a spinner and stays disabled. */
  busy: boolean;
  /** Busy, or nothing to send (empty field). */
  disabled: boolean;
  beautify: () => void;
  /** Instructed arm of the same rewrite seam. */
  instructed: (instruction: string) => void;
};

function beginSubmission(
  pendingRef: RefObject<boolean>,
  setPending: Dispatch<SetStateAction<boolean>>,
  originalRef: RefObject<string | null>,
  value: string,
) {
  pendingRef.current = true;
  setPending(true);
  originalRef.current = value;
}

/** One rewrite fetcher per open form field. `action` is the field's own route. */
export function useRewriteField({
  field,
  value,
  onReplace,
  action,
  mode,
  onFactNeeded,
}: {
  field: string;
  value: string;
  onReplace: (next: string) => void;
  /** The POST target — the route whose action gates this field's realm. */
  action: string;
  /** "draft" suppresses the applied/undo toast because the caller shows a draft. */
  mode?: "replace" | "draft";
  /** Where a fact_needed question goes; omitted means a plain toast. */
  onFactNeeded?: (question: string) => void;
}): RewriteControl {
  const { t } = useTranslation("rewrite");
  const fetcher = useFetcher<RewriteData>();
  // A cut-off rewrite is this hook's own error toast, so the page's
  // Banner leaves it out (D-248).
  useSendFailedInPlace(fetcher.data);
  const originalRef = useRef<string | null>(null);
  const pendingRef = useRef(false);
  // A new submission begins while the previous fetcher payload is still
  // visible. Consume each response identity once so that stale success cannot
  // replace the freshly requested draft during that idle render gap.
  const consumedRef = useRef<RewriteData | undefined>(undefined);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    // During submission, `fetcher.data` still belongs to the previous request.
    // Consume the response only after the action enters revalidation.
    if (
      fetcher.state === "submitting" ||
      fetcher.data === undefined ||
      !pendingRef.current ||
      fetcher.data === consumedRef.current
    )
      return;
    const original = originalRef.current;
    if (original === null) return;
    consumedRef.current = fetcher.data;
    originalRef.current = null;
    pendingRef.current = false;
    setPending(false);
    applyRewriteOutcome({ data: fetcher.data, original, onReplace, t, mode, onFactNeeded });
  }, [fetcher.state, fetcher.data, onReplace, t, mode, onFactNeeded]);

  return {
    busy: pending || fetcher.state !== "idle",
    disabled: value.trim() === "" || pending || fetcher.state !== "idle",
    beautify: () => {
      if (pendingRef.current) return;
      beginSubmission(pendingRef, setPending, originalRef, value);
      fetcher.submit(
        { _action: "rewrite-field", kind: "beautify", field, text: value },
        { method: "post", action },
      );
    },
    instructed: (instruction: string) => {
      if (instruction.trim() === "" || pendingRef.current) return;
      beginSubmission(pendingRef, setPending, originalRef, value);
      fetcher.submit(
        { _action: "rewrite-field", kind: "instructed", field, text: value, instruction },
        { method: "post", action },
      );
    },
  };
}

/** The pill itself uses icon + text and never color alone. */
export function RewriteButton({ control, testId }: { control: RewriteControl; testId: string }) {
  const { t } = useTranslation("rewrite");
  return (
    <Button
      variant="outline"
      size="sm"
      className="whitespace-nowrap rounded-full"
      aria-label={t("ariaLabel")}
      busy={control.busy}
      disabled={control.disabled}
      onClick={control.beautify}
      data-testid={testId}
    >
      {/* Idle keeps the static ✦ identity; busy swaps it for Button's Spinner. */}
      {control.busy ? null : <span aria-hidden="true">✦</span>}
      {t("button")}
    </Button>
  );
}

/**
 * Fixed preset vocabulary with stable IDs. The localized label itself travels
 * as the instruction so the model receives exactly what the user selected.
 * Number-related requests remain model judgments rather than client heuristics.
 */
export const REWRITE_PRESET_KEYS = ["concise", "resultsFirst", "addNumbers"] as const;
export type RewritePresetKey = (typeof REWRITE_PRESET_KEYS)[number];

/** Preset labels use extractable literal keys per `docs/i18n.md`. */
function rewritePresetLabels(t: TFunction): Record<RewritePresetKey, string> {
  return {
    concise: t("rewrite:presets.concise"),
    resultsFirst: t("rewrite:presets.resultsFirst"),
    addNumbers: t("rewrite:presets.addNumbers"),
  };
}

/**
 * The sent instruction is ONLY the input's visible text (exported for tests):
 * a chip click appends its label through the locale's joiner. A
 * whitespace-only current value is replaced by the label alone; a non-empty
 * current value is kept verbatim ahead of the joiner. No dedupe — the input
 * stays free-editable, so repeats are the user's to keep or fix.
 */
export function appendInstruction(current: string, label: string, joiner: string): string {
  if (current.trim() === "") return label;
  return `${current}${joiner}${label}`;
}

/**
 * Insert-model state for one instruction input, shared by the chip surfaces:
 * `insert` appends a preset label into the visible text and returns focus to
 * the input. The caret lands at the end because assigning a controlled input
 * a new value collapses the selection to its end.
 */
export function useInstructionField(): {
  instruction: string;
  setInstruction: Dispatch<SetStateAction<string>>;
  trimmed: string;
  inputRef: RefObject<HTMLInputElement | null>;
  insert: (label: string) => void;
} {
  const { t } = useTranslation("rewrite");
  const [instruction, setInstruction] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const insert = (label: string): void => {
    setInstruction((current) => appendInstruction(current, label, t("presets.joiner")));
    inputRef.current?.focus();
  };
  return { instruction, setInstruction, trimmed: instruction.trim(), inputRef, insert };
}

/**
 * The empty-instruction helper under the input — the run button's "why it is
 * disabled" carried as text, never color alone. `id` is what the input's
 * `aria-describedby` points at; the test id is the same string unless the
 * caller's own is built from text a person entered, which an id never holds.
 */
export function InstructionEmptyHint({ id, testId = id }: { id: string; testId?: string }) {
  const { t } = useTranslation("rewrite");
  return (
    <p className="m-0 text-fg-muted text-sub" id={id} data-testid={testId}>
      {t("instruction.emptyHint")}
    </p>
  );
}

/**
 * The preset chips row as plain insert buttons: clicking one appends its
 * localized label into the instruction input, so the input alone shows what
 * will be sent. No selection state, no `aria-pressed` — chips never carry
 * state the input does not show.
 */
export function RewritePresetChips({
  presets,
  onInsert,
  testIdPrefix,
}: {
  presets: readonly RewritePresetKey[];
  onInsert: (label: string) => void;
  testIdPrefix: string;
}) {
  const { t } = useTranslation("rewrite");
  const labels = rewritePresetLabels(t);
  return (
    // biome-ignore lint/a11y/useSemanticElements: <fieldset>/<legend> would render a visible caption; the button row uses the role="group" + aria-label contract.
    <div
      role="group"
      aria-label={t("presets.groupLabel")}
      className="flex flex-wrap items-center gap-2"
    >
      {presets.map((key) => (
        <button
          key={key}
          type="button"
          onClick={() => onInsert(labels[key])}
          className={cn(
            "coarse-hit-target inline-flex cursor-pointer items-center rounded-full border border-border-soft bg-transparent px-2.5 py-0.5 text-fg-muted text-meta hover:bg-ink-tint",
            FOCUS_RING,
          )}
          data-testid={`${testIdPrefix}-preset-${key}`}
        >
          {labels[key]}
        </button>
      ))}
    </div>
  );
}

/**
 * Instructed rewrite with optional insert-type preset chips and one free-form
 * instruction. The input's trimmed text is the whole truth: chips only append
 * into it, the empty state explains itself under the input, and a non-empty
 * instruction promotes the run button to solid. Callers opt into presets;
 * surfaces that omit them retain the same markup.
 */
export function InstructedRewrite({
  control,
  testId,
  presets,
}: {
  control: RewriteControl;
  testId: string;
  presets?: readonly RewritePresetKey[];
}) {
  const { t } = useTranslation("rewrite");
  const { instruction, setInstruction, trimmed, inputRef, insert } = useInstructionField();
  const lastCompositionEnd = useRef<number | null>(null);
  const canRun = !control.disabled && trimmed !== "";
  const run = () => {
    if (!canRun) return;
    control.instructed(trimmed);
  };
  // Not derived from `testId`: a caller builds that from the entry it sits on.
  const hintId = useId();
  return (
    <div className="flex flex-col gap-2">
      {presets !== undefined && presets.length > 0 ? (
        <RewritePresetChips presets={presets} onInsert={insert} testIdPrefix={testId} />
      ) : null}
      {/* The field and the run button share a line while both fit; where they
          do not, the button moves whole under the field, at the line's start. */}
      <div className="flex flex-wrap items-end gap-2">
        <Field label={t("instruction.label")} className="min-w-0 grow">
          <Input
            ref={inputRef}
            value={instruction}
            placeholder={t("instruction.placeholder")}
            aria-describedby={trimmed === "" ? hintId : undefined}
            onChange={(event) => setInstruction(event.target.value)}
            onCompositionEnd={() => {
              lastCompositionEnd.current = Date.now();
            }}
            onKeyDown={(event) => {
              // The hands sit INSIDE the field's save <Form> on the employer
              // faces — without this, Enter triggers HTML implicit submission
              // and PERSISTS the field (the exact thing the rewrite must not
              // do). Enter runs the rewrite instead (the SkillChipsField
              // precedent); an empty instruction does nothing.
              if (event.nativeEvent.isComposing || event.key !== "Enter") return;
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
              run();
            }}
            data-testid={`${testId}-instruction`}
          />
        </Field>
        <Button
          variant={trimmed === "" ? "outline" : "solid"}
          size="control"
          className="whitespace-nowrap"
          disabled={!canRun}
          busy={control.busy}
          onClick={run}
          data-testid={`${testId}-run`}
        >
          {t("instruction.run")}
        </Button>
      </div>
      {trimmed === "" ? <InstructionEmptyHint id={hintId} testId={`${testId}-empty-hint`} /> : null}
    </div>
  );
}

/**
 * Converts `fact_needed` into a human request. The only write is the user's own
 * typed line with no AI composition between input and save. Deferring closes
 * with zero writes and the card uses neutral request styling.
 */
export function FactAskCard({
  question,
  busy,
  onAdd,
  onLater,
  testId,
}: {
  question: string;
  busy: boolean;
  onAdd: (line: string) => void;
  onLater: () => void;
  testId: string;
}) {
  const { t } = useTranslation("rewrite");
  const [line, setLine] = useState("");
  return (
    <div
      className="flex flex-col gap-2 rounded-input border border-border-soft bg-surface p-3"
      data-testid={testId}
    >
      <p className="m-0 text-fg text-sub" data-testid={`${testId}-question`}>
        {question}
      </p>
      <Field label={t("factAsk.addLabel")}>
        <Input
          value={line}
          placeholder={t("factAsk.placeholder")}
          onChange={(event) => setLine(event.target.value)}
          data-testid={`${testId}-input`}
        />
      </Field>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="solid"
          size="sm"
          busy={busy}
          disabled={busy || line.trim() === ""}
          onClick={() => {
            const trimmed = line.trim();
            if (trimmed === "") return;
            onAdd(trimmed);
          }}
          data-testid={`${testId}-add`}
        >
          {t("factAsk.add")}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={onLater}
          data-testid={`${testId}-later`}
        >
          {t("factAsk.later")}
        </Button>
      </div>
    </div>
  );
}

/**
 * Both hands on one field — the ✦ pill plus the instructed
 * row, sharing ONE fetcher (one in-flight rewrite per field). The employer
 * faces mount this next to each free-text field; `data-rewrite-field`
 * carries the closed-vocabulary field id (test-mappable per field).
 */
export function RewriteHands({
  field,
  value,
  onReplace,
  action,
  testId,
}: {
  field: string;
  value: string;
  onReplace: (next: string) => void;
  action: string;
  testId: string;
}) {
  const control = useRewriteField({ field, value, onReplace, action });
  return (
    <div className="flex flex-col gap-2" data-rewrite-field={field} data-testid={testId}>
      <div>
        <RewriteButton control={control} testId={`${testId}-beautify`} />
      </div>
      <InstructedRewrite control={control} testId={testId} />
    </div>
  );
}
