import { useOnboardingEdits } from "./onboarding-steps";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher, useRevalidator } from "react-router";
import { deepEqualJson } from "../lib/deep-equal-json";
import { isTransportFailed, sendFailedText, type TransportFailed } from "../lib/transport-failure";
import { useSendFailedInPlace } from "../lib/use-send-failed";
import type { ProfileFieldSection } from "../profile-required-fields";
import { useEntryFormOpening } from "./entry-form-door";
import { type YearMonthParts, formatIsoParts } from "./profile-period";
import { Banner } from "./ui/banner";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
import { STANDALONE_LINK_CLASSES } from "./ui/cn";
import { Select } from "./ui/select";
import { SendFailedBanner } from "./ui/send-failed-banner";
import { toast, UNDO_TOAST_MS } from "./ui/toast";
import { useProfileDirtyState } from "./profile-dirty-state";

/**
 * Shared infrastructure for the entry-unit profile workspace:
 * one fetcher per open form / delete, POSTing the `_action` intents of
 * `/profile` (upsert-entry / delete-entry / update-basics). The fetcher
 * result is picked up right when the action returns (`state="loading"`,
 * not idle); waiting for idle races the
 * revalidation unmount and drops the toast.
 */

export type ProfileIntentFailure =
  | { error: string; conflict?: boolean }
  | { fieldErrors: Array<{ path: string; message: string }> };

export type ProfileIntentData =
  | { ok: true; version: number; noop?: boolean }
  | ProfileIntentFailure;

function toFormData(fields: Record<string, string>): FormData {
  const formData = new FormData();
  for (const [key, value] of Object.entries(fields)) formData.set(key, value);
  return formData;
}

export function useProfileIntent(handlers: {
  scope?: string;
  onOk?: (version: number, noop: boolean) => void;
  onFailure?: (failure: ProfileIntentFailure) => void;
  /**
   * A send cut off before the server's verdict (D-248). A caller that keeps
   * state of its own around the send (an optimistic hide, a serial queue)
   * settles it here and says the failure itself; without it, the form's
   * `IntentFailureBanner` says it from `failure`.
   */
  onTransportFailed?: (failed: TransportFailed) => void;
}): {
  submit: (fields: Record<string, string>) => boolean;
  busy: boolean;
  /** The server's refusal, or a send cut off before its verdict (D-248). */
  failure: ProfileIntentFailure | TransportFailed | null;
} {
  const fetcher = useFetcher<ProfileIntentData | TransportFailed>();
  const revalidator = useRevalidator();
  const pendingRef = useRef(false);
  // Response identity: a handler that submits again from onOk re-arms
  // pendingRef while the previous response still sits on the fetcher — it
  // must not be consumed twice.
  const consumedRef = useRef<ProfileIntentData | TransportFailed | null>(null);
  const submittedRevisionRef = useRef<number | null>(null);
  const [failure, setFailure] = useState<ProfileIntentFailure | TransportFailed | null>(null);
  useOnboardingEdits(() => pendingRef.current || failure !== null || fetcher.state !== "idle");
  const { onOk, onFailure, onTransportFailed } = handlers;
  // A caller that says a cut-off send itself (`onTransportFailed`, a toast)
  // registers it here, so the page's Banner leaves it out — one voice per
  // failure (D-248). A form seat registers in `IntentFailureBanner`, where
  // it is shown; a caller with no seat is heard by the page's Banner, whose
  // retry is the pressed hand.
  useSendFailedInPlace(onTransportFailed !== undefined ? fetcher.data : undefined);
  const [pending, setPending] = useState(false);
  const dirtyState = useProfileDirtyState();
  const markSaved = dirtyState?.markSaved;
  const markFailed = dirtyState?.markFailed;
  const markSaving = dirtyState?.markSaving;
  const scope = handlers.scope;
  const { revalidate } = revalidator;

  useEffect(() => {
    // During submission, `fetcher.data` still belongs to the previous request.
    // Consume the response only after the action enters revalidation.
    if (
      fetcher.state === "submitting" ||
      fetcher.data === undefined ||
      !pendingRef.current ||
      fetcher.data === consumedRef.current
    ) {
      return;
    }
    consumedRef.current = fetcher.data;
    pendingRef.current = false;
    setPending(false);
    if (isTransportFailed(fetcher.data)) {
      // Cut off before the verdict: the form stays with what was typed and
      // its own Banner says so; the pressed button is the retry. Not a
      // server refusal, so `onFailure` (typed on the verdict) stays unheard,
      // and no revalidation — the server's state did not change.
      setFailure(fetcher.data);
      if (scope !== undefined && submittedRevisionRef.current !== null) {
        markFailed?.(scope, submittedRevisionRef.current);
      }
      onTransportFailed?.(fetcher.data);
      return;
    }
    if ("ok" in fetcher.data) {
      setFailure(null);
      if (scope !== undefined && submittedRevisionRef.current !== null) {
        markSaved?.(scope, submittedRevisionRef.current);
      }
      onOk?.(fetcher.data.version, fetcher.data.noop === true);
      return;
    }
    setFailure(fetcher.data);
    if (scope !== undefined && submittedRevisionRef.current !== null) {
      markFailed?.(scope, submittedRevisionRef.current);
    }
    onFailure?.(fetcher.data);
    // A conflict means the page's version went stale. React Router skips
    // revalidation on 4xx, so refresh the loader data explicitly — the retry
    // then carries the fresh version while the typed form values stay put.
    if ("conflict" in fetcher.data && fetcher.data.conflict === true) revalidate();
  }, [
    fetcher.state,
    fetcher.data,
    onOk,
    onFailure,
    onTransportFailed,
    revalidate,
    markSaved,
    markFailed,
    scope,
  ]);

  return {
    submit: (fields) => {
      if (pendingRef.current) return false;
      submittedRevisionRef.current = scope === undefined ? null : (markSaving?.(scope) ?? null);
      pendingRef.current = true;
      setPending(true);
      fetcher.submit(toFormData(fields), { method: "post", action: "/profile" });
      return true;
    },
    busy: pending || fetcher.state !== "idle",
    // A cut-off answer is the failure from the render it arrives in, so the
    // form's seat and its registration land before the first paint.
    failure: isTransportFailed(fetcher.data) ? fetcher.data : failure,
  };
}

/**
 * What an entry save sends besides its index, so it lands on the entry its
 * form opened on. An edit sends that entry as `snapshot`: the server
 * finds it by value in the latest document, the way a delete does, and
 * refuses the save when it was changed or removed elsewhere. An add sends
 * `insert`, so it is placed and never written over an entry added elsewhere.
 *
 * A refusal re-reads the page while the form keeps what was typed. The form
 * takes the re-read entry at its position as what it opened on only when the
 * section still holds as many entries as it opened with; otherwise that
 * position may hold another entry, and the retry is refused again.
 */
export function useEntryAddress(
  /** The stored entry the form edits; `null` or absent when it adds one. */
  opened: object | null | undefined,
  /** How many entries the section holds; absent, a refusal never re-takes. */
  sectionLength: number | undefined,
): { fields: () => Record<string, string>; onConflict: () => void } {
  const openedRef = useRef({ entry: opened ?? null, length: sectionLength });
  const awaitingReadRef = useRef(false);
  useEffect(() => {
    if (!awaitingReadRef.current || (opened ?? null) === openedRef.current.entry) return;
    awaitingReadRef.current = false;
    const sameCount = sectionLength !== undefined && sectionLength === openedRef.current.length;
    if (opened != null && sameCount) openedRef.current = { entry: opened, length: sectionLength };
  }, [opened, sectionLength]);
  return {
    fields: (): Record<string, string> => {
      const { entry } = openedRef.current;
      return entry === null ? { insert: "1" } : { snapshot: JSON.stringify(entry) };
    },
    onConflict: () => {
      awaitingReadRef.current = true;
    },
  };
}

/** Whether a refusal is the stale-page conflict (the page re-reads on it). */
export function isConflictFailure(failure: ProfileIntentFailure): boolean {
  return "error" in failure && failure.conflict === true;
}

/**
 * Splits a fieldErrors failure between inline `Field error` slots and the
 * banner: the form claims errors under its own section whose tail key is one
 * of its drawn fields (one entry per request, so the index segment is
 * ignored); everything else stays for the banner as the residual.
 */
export function splitFieldErrors(
  failure: ProfileIntentFailure | TransportFailed | null,
  section: ProfileFieldSection,
  drawnKeys: readonly string[],
): {
  fieldErrorOf: (key: string) => string | undefined;
  residual: ProfileIntentFailure | TransportFailed | null;
} {
  if (failure === null || isTransportFailed(failure) || "error" in failure) {
    return { fieldErrorOf: () => undefined, residual: failure };
  }
  const inline = new Map<string, string>();
  for (const fieldError of failure.fieldErrors) {
    const segments = fieldError.path.split(".");
    const tail = segments[segments.length - 1] ?? "";
    if (segments[0] !== section || !drawnKeys.includes(tail)) continue;
    // First message wins per field; a same-field duplicate adds nothing.
    if (!inline.has(tail)) inline.set(tail, fieldError.message);
  }
  return {
    fieldErrorOf: (key) => inline.get(key),
    // Keep the complete request failure in the summary as well as the inline
    // slots. The summary is the keyboard starting point; inline copy remains
    // beside each control for correction.
    residual: failure,
  };
}

/**
 * Live required feedback: after the field's first onChange in this form
 * instance, a trim-empty value shows the required copy BEFORE any save and
 * clears the moment the value is non-empty. Untouched fields (a new form's
 * initial blanks) stay silent; the server re-parse remains the only gate.
 */
export function useLiveRequiredError(value: string): {
  error: string | undefined;
  markEdited: () => void;
} {
  const { t } = useTranslation("profile");
  const [edited, setEdited] = useState(false);
  return {
    error: edited && value.trim() === "" ? t("editor.error.required") : undefined,
    markEdited: () => setEdited(true),
  };
}

export function IntentFailureBanner({
  failure,
  testId,
  fieldTargets = {},
}: {
  failure: ProfileIntentFailure | TransportFailed | null;
  testId: string;
  fieldTargets?: Readonly<Record<string, string>>;
}) {
  const { t } = useTranslation("profile");
  const summaryRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (failure !== null && "fieldErrors" in failure) summaryRef.current?.focus();
  }, [failure]);
  // This seat says the cut-off send it shows, so the page's Banner leaves it out (D-248).
  useSendFailedInPlace(failure);
  if (failure === null) return null;
  // A send cut off before the verdict: the page's one Banner, in this form's
  // seat, with no second hand — the form's own button is the retry (D-248).
  if (isTransportFailed(failure)) return <SendFailedBanner failed={failure} />;
  if ("error" in failure) {
    return (
      <Banner variant="error" data-testid={`${testId}-error`}>
        {failure.error}
      </Banner>
    );
  }
  // Messages arrive server-translated; the raw path never reaches the UI.
  return (
    <div ref={summaryRef} tabIndex={-1}>
      <Banner variant="error" data-testid={`${testId}-field-errors`}>
        <p className="m-0 font-semibold">{t("editor.error.summaryHeading")}</p>
        <ul className="m-0 flex flex-col gap-1 pl-5">
          {failure.fieldErrors.map((fieldError, index) => {
            const tail = fieldError.path.split(".").at(-1) ?? "";
            const targetTestId = fieldTargets[tail];
            return (
              // biome-ignore lint/suspicious/noArrayIndexKey: two issues can share one path, so the key carries the position.
              <li key={`${fieldError.path}-${index}`}>
                {targetTestId === undefined ? (
                  fieldError.message
                ) : (
                  <a
                    className={STANDALONE_LINK_CLASSES}
                    href={`#profile-invalid-${targetTestId}`}
                    onClick={(event) => {
                      const target = document.querySelector<HTMLElement>(
                        `[data-testid="${targetTestId}"]`,
                      );
                      if (target === null) return;
                      event.preventDefault();
                      target.id ||= `profile-invalid-${targetTestId}`;
                      target.focus();
                      target.scrollIntoView?.({ block: "center" });
                    }}
                  >
                    {fieldError.message}
                  </a>
                )}
              </li>
            );
          })}
        </ul>
      </Banner>
    </div>
  );
}

/**
 * Shared inline entry form with fields, a failure banner, and confirm/cancel
 * actions. Confirmation uses the regular solid treatment; amber remains
 * reserved for human decisions. While its send is out, only the fields sit in
 * a disabled frame: the pressed Save spins and keeps the focus, and
 * Cancel is unavailable (D-397 (6)). One beat after it appears its
 * first field takes the focus; where focus goes once the form closes is the
 * caller's (both `entry-form-door.ts`).
 */
export function EntryFormShell({
  testId,
  submitLabel,
  busy,
  failure,
  fieldTargets,
  onSubmit,
  onCancel,
  children,
}: {
  testId: string;
  submitLabel: string;
  busy: boolean;
  failure: ProfileIntentFailure | TransportFailed | null;
  fieldTargets?: Readonly<Record<string, string>>;
  onSubmit: () => void;
  onCancel: () => void;
  children: ReactNode;
}) {
  const { t } = useTranslation("profile");
  const dirtyState = useProfileDirtyState();
  const frameRef = useEntryFormOpening<HTMLFieldSetElement>();
  return (
    <fieldset
      ref={frameRef}
      className="m-0 flex min-w-0 flex-col gap-3 rounded-input border border-border-soft p-4"
      data-testid={testId}
      data-profile-dirty-scope={testId}
    >
      <IntentFailureBanner failure={failure} testId={testId} fieldTargets={fieldTargets} />
      <fieldset disabled={busy} className="m-0 flex min-w-0 flex-col gap-3 border-0 p-0">
        {children}
      </fieldset>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="solid"
          size="sm"
          onClick={onSubmit}
          busy={busy}
          disabled={busy}
          data-testid={`${testId}-submit`}
        >
          {submitLabel}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={busy}
          onClick={() => {
            dirtyState?.markSaved(testId);
            onCancel();
          }}
          data-testid={`${testId}-cancel`}
        >
          {t("editor.entry.cancel")}
        </Button>
      </div>
    </fieldset>
  );
}

type PendingDelete = {
  index: number;
  /** Serialized form of `entry` — the POST body and the undo restore payload. */
  snapshot: string;
  entry: object;
  label: string;
};

/**
 * Optimistic entry delete with an undo toast per completed
 * request. Same-section requests run through a serial queue (one fetcher, a
 * pending queue, and a completion dispatch carrying the fresh version the
 * server returned) so a rapid second delete queues instead of aborting the
 * in-flight POST. The undo re-inserts the deleted snapshot at its old index
 * via `upsert-entry`+`insert`, using the version its delete returned.
 */
export function useEntryDeletion(
  section: string,
  entries: readonly object[],
): {
  requestDelete: (args: { index: number; entry: object; label: string; version: number }) => void;
  isHidden: (index: number) => boolean;
} {
  const { t } = useTranslation("profile");
  // Hidden rows are addressed by VALUE (deep equality with the requested
  // snapshot) because revalidation renumbers indices, and each hide lives
  // until its request fails (released immediately, rows reappear honestly) or
  // until the revalidation after its success reflects the removal (no flash).
  const [hides, setHides] = useState<Array<{ pending: PendingDelete; settled: boolean }>>([]);
  const queueRef = useRef<PendingDelete[]>([]);
  const activeRef = useRef<PendingDelete | null>(null);
  // Track in-flight state synchronously: fetcher state stays idle until the
  // render after submit, and a second click in that window must queue.
  const inFlightRef = useRef(false);

  // Fresh entries reflect every settled deletion (the loader read follows the
  // write); keeping a settled hide longer could hide a row undo restored.
  // biome-ignore lint/correctness/useExhaustiveDependencies: the entries parameter IS reactive — a new loader array is the signal that revalidation landed
  useEffect(() => {
    setHides((current) =>
      current.some((hide) => hide.settled) ? current.filter((hide) => !hide.settled) : current,
    );
  }, [entries]);

  const undo = useProfileIntent({
    onOk: () => toast({ title: t("editor.toast.undone") }),
    onFailure: (failure) =>
      toast({
        title: "error" in failure ? failure.error : t("editor.toast.undoFailed"),
        variant: "error",
      }),
    // The delete and its undo say their refusals in an error toast, so a
    // cut-off send is said there too (D-248); the in-place registration keeps
    // the page's Banner from saying it twice.
    onTransportFailed: (failed) => toast({ title: sendFailedText(t, failed), variant: "error" }),
  });
  const undoSubmit = undo.submit;

  const remove = useProfileIntent({
    onOk: (version, noop) => {
      const finished = activeRef.current;
      activeRef.current = null;
      inFlightRef.current = false;
      if (finished !== null) {
        setHides((current) =>
          current.map((hide) => (hide.pending === finished ? { ...hide, settled: true } : hide)),
        );
        // A noop removed nothing (the target was already gone): the request
        // that actually deleted the row owns the undo toast.
        if (!noop) {
          toast({
            title: t("editor.toast.deleted", { label: finished.label }),
            durationMs: UNDO_TOAST_MS,
            action: {
              label: t("common:action.undo"),
              onClick: () =>
                undoSubmit({
                  _action: "upsert-entry",
                  section,
                  index: String(finished.index),
                  insert: "1",
                  entry: finished.snapshot,
                  expectedVersion: String(version),
                }),
            },
          });
        }
      }
      // The version chain keeps queued deletes on the initial-apply path.
      const next = queueRef.current.shift();
      if (next !== undefined) dispatch(next, version);
    },
    onFailure: (failure) =>
      releaseAfterFailure("error" in failure ? failure.error : t("editor.toast.deleteFailed")),
    // Cut off before the verdict: the server deleted nothing, so the rows
    // reappear and the section is free again — the same release as a
    // refusal, said with the cut-off sentence (D-248).
    onTransportFailed: (failed) => releaseAfterFailure(sendFailedText(t, failed)),
  });
  function releaseAfterFailure(title: string): void {
    activeRef.current = null;
    inFlightRef.current = false;
    // Never replay queued requests after an error (the serialized-save
    // posture); release every unsettled hide and report once.
    queueRef.current = [];
    setHides((current) => current.filter((hide) => hide.settled));
    toast({ title, variant: "error" });
  }
  const removeSubmit = remove.submit;

  const dispatch = (pending: PendingDelete, version: number) => {
    inFlightRef.current = true;
    activeRef.current = pending;
    removeSubmit({
      _action: "delete-entry",
      section,
      index: String(pending.index),
      snapshot: pending.snapshot,
      expectedVersion: String(version),
    });
  };

  return {
    requestDelete: ({ index, entry, label, version }) => {
      const pending: PendingDelete = { index, snapshot: JSON.stringify(entry), entry, label };
      setHides((current) => [...current, { pending, settled: false }]);
      if (inFlightRef.current) {
        queueRef.current.push(pending);
        return;
      }
      dispatch(pending, version);
    },
    isHidden: (index) => {
      const entry = entries[index];
      if (entry === undefined || hides.length === 0) return false;
      const cap = hides.filter((hide) => deepEqualJson(hide.pending.entry, entry)).length;
      if (cap === 0) return false;
      // Hide the first `cap` rows deep-equal to a requested snapshot — any of
      // them is the same row to the user, and the server picks by proximity.
      const rank = entries.slice(0, index).filter((other) => deepEqualJson(other, entry)).length;
      return rank < cap;
    },
  };
}

const YEAR_RANGE_FLOOR = 1960;

function yearOptions(existing: number | undefined): number[] {
  const top = new Date().getFullYear();
  const years: number[] = [];
  if (existing !== undefined && existing > top) years.push(existing);
  for (let year = top; year >= YEAR_RANGE_FLOOR; year -= 1) years.push(year);
  if (existing !== undefined && existing < YEAR_RANGE_FLOOR) years.push(existing);
  return years;
}

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

export function YearMonthSelects({
  parts,
  minParts,
  onChange,
  testIdPrefix,
  yearAria,
  monthAria,
  invalid,
  describedBy,
}: {
  parts: YearMonthParts;
  /** End-date selectors offer only values at or after the start. */
  minParts?: YearMonthParts;
  onChange: (next: YearMonthParts) => void;
  testIdPrefix: string;
  yearAria: string;
  monthAria: string;
  invalid?: boolean;
  describedBy?: string;
}) {
  const { t } = useTranslation("profile");
  const years = yearOptions(parts.year).filter(
    (year) => minParts?.year === undefined || year >= minParts.year,
  );
  const months = MONTHS.filter(
    (month) =>
      minParts?.year === undefined ||
      minParts.month === undefined ||
      parts.year === undefined ||
      parts.year > minParts.year ||
      month >= minParts.month,
  );
  // The month takes its width from its longest option and never goes below
  // 80px; it gives way only in a box narrower than itself. A box narrower than the pair takes the missing width from the year,
  // down to the year's own longest option; if the pair still does not fit, the
  // month moves to the line below (D-328).
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select
        oneLine
        className="w-24 min-w-max max-w-24 flex-1"
        aria-label={yearAria}
        aria-describedby={describedBy}
        invalid={invalid}
        value={parts.year === undefined ? "" : String(parts.year)}
        onChange={(event) => {
          const year = event.target.value === "" ? undefined : Number(event.target.value);
          onChange(year === undefined ? {} : { year, month: parts.month });
        }}
        data-testid={`${testIdPrefix}-year`}
      >
        <option value="">{t("editor.period.yearPlaceholder")}</option>
        {years.map((year) => (
          <option key={year} value={year}>
            {year}
          </option>
        ))}
      </Select>
      <Select
        oneLine
        className="w-auto min-w-20 flex-none"
        aria-label={monthAria}
        aria-describedby={describedBy}
        invalid={invalid}
        value={parts.month === undefined ? "" : String(parts.month)}
        onChange={(event) => {
          const month = event.target.value === "" ? undefined : Number(event.target.value);
          onChange(month === undefined ? { year: parts.year } : { year: parts.year, month });
        }}
        disabled={parts.year === undefined}
        data-testid={`${testIdPrefix}-month`}
      >
        <option value="">{t("editor.period.monthPlaceholder")}</option>
        {months.map((month) => (
          <option key={month} value={month}>
            {month}
          </option>
        ))}
      </Select>
    </div>
  );
}

export type PeriodValue = { start: YearMonthParts; end: YearMonthParts; current: boolean };

/**
 * Clears end parts that would precede the start. Clamp both start and end
 * changes because changing only the end year retains its previous month.
 */
export function clampEnd(start: YearMonthParts, end: YearMonthParts): YearMonthParts {
  if (start.year === undefined || end.year === undefined) return end;
  if (end.year < start.year) return {};
  if (
    end.year === start.year &&
    start.month !== undefined &&
    end.month !== undefined &&
    end.month < start.month
  )
    return { year: end.year };
  return end;
}

/**
 * Renders visible start and end labels over year/month selects. Marking an
 * entry current removes the end controls and keeps `endDate` empty. Each
 * label-and-pair box may be narrower than its pair, so the pair inside is
 * held to the wrapping row (D-321): its year gives way down to its own
 * words, then its month moves to the line below (D-328).
 */
export function PeriodFields({
  value,
  onChange,
  currentLabel,
  testIdPrefix,
}: {
  value: PeriodValue;
  onChange: (next: PeriodValue) => void;
  currentLabel: string;
  testIdPrefix: string;
}) {
  const { t } = useTranslation("profile");
  return (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-end gap-x-3 gap-y-2">
        <div className="min-w-0">
          <span className="mb-1 block text-fg-muted text-meta">{t("editor.period.start")}</span>
          <YearMonthSelects
            parts={value.start}
            onChange={(start) => onChange({ ...value, start, end: clampEnd(start, value.end) })}
            testIdPrefix={`${testIdPrefix}-start`}
            yearAria={t("editor.period.startYearAria")}
            monthAria={t("editor.period.startMonthAria")}
          />
        </div>
        {value.current ? null : (
          <>
            <span aria-hidden="true" className="pb-2 text-fg-faint">
              {t("editor.period.rangeSeparator")}
            </span>
            <div className="min-w-0">
              <span className="mb-1 block text-fg-muted text-meta">{t("editor.period.end")}</span>
              <YearMonthSelects
                parts={value.end}
                minParts={value.start}
                onChange={(end) => onChange({ ...value, end: clampEnd(value.start, end) })}
                testIdPrefix={`${testIdPrefix}-end`}
                yearAria={t("editor.period.endYearAria")}
                monthAria={t("editor.period.endMonthAria")}
              />
            </div>
          </>
        )}
        <Checkbox
          checked={value.current}
          onChange={(event) =>
            onChange(
              event.target.checked
                ? { ...value, current: true, end: {} }
                : { ...value, current: false },
            )
          }
          labelClassName="mb-2"
          data-testid={`${testIdPrefix}-current`}
        >
          {currentLabel}
        </Checkbox>
      </div>
    </div>
  );
}

/**
 * Serialize a `PeriodValue` back to contract fields. `current` persists as a
 * contract value: checked = an explicit ongoing declaration; a dated
 * entry left unchecked declares `current: false`, which the write boundary
 * rejects unless an end date completes the period — the pre-save surface of
 * the "exactly one of endDate / current" rule. An undated, unchecked entry
 * carries no declaration at all (prune drops the undefined).
 */
export function periodDates(value: PeriodValue): {
  startDate: string | undefined;
  endDate: string | undefined;
  current: boolean | undefined;
} {
  return {
    startDate: formatIsoParts(value.start),
    endDate: value.current ? undefined : formatIsoParts(value.end),
    current: value.current ? true : value.start.year === undefined ? undefined : false,
  };
}
