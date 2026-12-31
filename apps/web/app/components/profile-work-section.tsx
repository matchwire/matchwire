import { normalizeSkillTerm, type WorkEntry } from "@matchwire/schema";
import type { TFunction } from "i18next";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { prune } from "../lib/prune";
import type { ClaimTrustBadge } from "../verification.server";
import { placeUnheldFocusAfterBeat, returnToEntryFormDoor } from "./entry-form-door";
import { DRAFT_CARD_CLASSES, DraftActs, DraftSourceLine } from "./import-draft-parts";
import {
  EntryFormShell,
  type PeriodValue,
  PeriodFields,
  isConflictFailure,
  periodDates,
  splitFieldErrors,
  useEntryAddress,
  useEntryDeletion,
  useLiveRequiredError,
  useProfileIntent,
} from "./profile-entry-form";
import { useProfileDirtyState } from "./profile-dirty-state";
import {
  EntryBadge,
  SECTION_CLASSES,
  SECTION_HEAD_CLASSES,
  SECTION_TITLE_CLASSES,
} from "./profile-entry-section";
import {
  FactAskCard,
  InstructionEmptyHint,
  REWRITE_PRESET_KEYS,
  RewriteButton,
  RewritePresetChips,
  useInstructionField,
  useRewriteField,
} from "./rewrite-parts";
import { isRequiredProfileField } from "../profile-required-fields";
import { isImeCommitEnter } from "./search/ime-guard";
import { EMPLOYMENT_TYPE_ORDER, profileEmploymentTypeLabels } from "./profile-labels";
import { parseIsoParts, periodText, tenureText } from "./profile-period";
import { Button } from "./ui/button";
import { Field } from "./ui/field";
import { Input, Textarea } from "./ui/input";
import { TermCombobox, type TermComboboxHit } from "./ui/term-combobox";
import { Select } from "./ui/select";

function periodValueOf(
  entry: WorkEntry | { startDate?: string; endDate?: string; current?: boolean } | undefined,
): PeriodValue {
  const start = parseIsoParts(entry?.startDate);
  const end = parseIsoParts(entry?.endDate);
  return {
    start,
    end,
    // An explicit stored declaration wins; only a legacy entry
    // without one falls back to the old start-without-end derivation, so it
    // still renders as ongoing and its next save makes the flag explicit.
    current:
      entry?.current ?? (entry !== undefined && start.year !== undefined && end.year === undefined),
  };
}

/** The keys this form renders as `Field`s — save errors on them show inline. */
const WORK_FORM_FIELDS = ["name", "position", "department", "employmentType"] as const;

/**
 * The work form requires only company and title; department is optional. New
 * manual entries default to full-time, while existing entries preserve a
 * missing employment type. Period and achievements are editable; other stored
 * fields pass through on the server. Canonical parsing remains the sole
 * contract validator.
 */
export function WorkEntryForm({
  initial,
  index,
  version,
  insert = false,
  prefillName,
  prefillSummary,
  onClose,
  onSaved,
  extraFields,
  companyNameCandidates = [],
  opened,
  sectionLength,
}: {
  initial?: WorkEntry;
  /**
   * The stored entry the form edits when that is not `initial` (the import
   * review prefills from a draft); `null` when the form adds an entry.
   */
  opened?: WorkEntry | null;
  /** How many work entries the profile holds (see `useEntryAddress`). */
  sectionLength?: number;
  index: number;
  version: number;
  insert?: boolean;
  prefillName?: string;
  /** Optional rewrite draft used to prefill achievements during editing. */
  prefillSummary?: string;
  onClose: () => void;
  /** Fires only after a successful save; cancel keeps the caller's draft. */
  onSaved?: () => void;
  /** Extra intent fields carrying import-review consumption identifiers. */
  extraFields?: Record<string, string>;
  /**
   * The person's OTHER work entries' company names — offered as candidates
   * regardless of the aggregate's k-threshold (the shortest path to one
   * spelling per company, which keeps consecutive-entry grouping intact).
   */
  companyNameCandidates?: readonly string[];
}) {
  const { t } = useTranslation("profile");
  const [name, setName] = useState(initial?.name ?? prefillName ?? "");
  const [position, setPosition] = useState(initial?.position ?? "");
  const [department, setDepartment] = useState(initial?.department ?? "");
  const [summary, setSummary] = useState(prefillSummary ?? initial?.summary ?? "");
  // Default only a new manual entry. Existing and imported entries retain their
  // source value, including an explicit unset state.
  const [employmentType, setEmploymentType] = useState(
    initial === undefined ? "FULL_TIME" : (initial.employmentType ?? ""),
  );
  const [period, setPeriod] = useState<PeriodValue>(() => periodValueOf(initial));
  const address = useEntryAddress(opened === undefined ? initial : opened, sectionLength);
  const intent = useProfileIntent({
    scope: "work-form",
    onOk: () => {
      onSaved?.();
      onClose();
    },
    onFailure: (failure) => {
      if (isConflictFailure(failure)) address.onConflict();
    },
  });
  const dirtyState = useProfileDirtyState();
  const fieldErrors = splitFieldErrors(intent.failure, "work", WORK_FORM_FIELDS);
  const nameLive = useLiveRequiredError(name);
  const positionLive = useLiveRequiredError(position);
  const nameError = nameLive.error ?? fieldErrors.fieldErrorOf("name");
  const positionError = positionLive.error ?? fieldErrors.fieldErrorOf("position");
  const employmentLabels = profileEmploymentTypeLabels(t);
  // The person's other company spellings, deduped on the shared fold —
  // offered on empty expansion (threshold-free) and merged ahead of the
  // aggregate's hits while typing.
  const ownCompanyNames = [
    ...new Map(
      companyNameCandidates.map((candidate) => [normalizeSkillTerm(candidate), candidate]),
    ).values(),
  ];
  const ownCompanyRows: TermComboboxHit[] = ownCompanyNames.map((candidate) => ({
    id: candidate,
    label: candidate,
    matchTexts: [candidate],
  }));
  const parseCompanyHits = (data: unknown): TermComboboxHit[] => {
    const payload = data as { hits?: Array<{ display: string }> } | undefined;
    const key = normalizeSkillTerm(name.trim());
    const own = ownCompanyRows.filter(
      (row) => key !== "" && normalizeSkillTerm(row.label).includes(key),
    );
    const seen = new Set(own.map((row) => normalizeSkillTerm(row.label)));
    const aggregate = (payload?.hits ?? [])
      .filter((hit) => !seen.has(normalizeSkillTerm(hit.display)))
      .map((hit) => ({ id: hit.display, label: hit.display, matchTexts: [hit.display] }));
    return [...own, ...aggregate];
  };
  // Beautify changes controlled client state only. Save remains explicit, and
  // undo restores the prior client value.
  const rewrite = useRewriteField({
    field: "work.summary",
    value: summary,
    onReplace: (next) => {
      dirtyState?.markDirty("work-form");
      setSummary(next);
    },
    action: "/profile",
  });
  const summaryId = useId();

  const onSubmit = () => {
    const entry = prune({
      ...initial,
      name,
      position,
      department,
      summary,
      employmentType: employmentType === "" ? undefined : employmentType,
      ...periodDates(period),
    });
    intent.submit({
      _action: "upsert-entry",
      section: "work",
      index: String(index),
      entry: JSON.stringify(entry),
      expectedVersion: String(version),
      ...(insert && { insert: "1" }),
      ...address.fields(),
      ...extraFields,
    });
  };

  return (
    <EntryFormShell
      testId="work-form"
      submitLabel={initial === undefined ? t("editor.entry.add") : t("editor.entry.save")}
      busy={intent.busy}
      failure={fieldErrors.residual}
      fieldTargets={{
        name: "work-form-name-input",
        position: "work-form-position",
        department: "work-form-department",
        employmentType: "work-form-employment",
        summary: "work-form-summary",
      }}
      onSubmit={onSubmit}
      onCancel={onClose}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        {/* Field-less on purpose: the listbox must not live inside a <label>
            — this shell mirrors Field's visual structure. */}
        <div data-testid="work-form-name-field">
          <span className="mb-1 flex items-baseline gap-1.5 text-fg-muted text-meta">
            {t("editor.field.companyName")}
            {isRequiredProfileField("work", "name") ? (
              <span className="text-fg-faint text-legend">{t("common:ui.required")}</span>
            ) : null}
          </span>
          <TermCombobox
            mode="single"
            value={name}
            onValueChange={(next) => {
              nameLive.markEdited();
              setName(next);
            }}
            searchPath="/api/companies"
            parseHits={parseCompanyHits}
            normalizeTerm={normalizeSkillTerm}
            onPick={(hit) => {
              nameLive.markEdited();
              dirtyState?.markDirty("work-form");
              setName(hit.label);
            }}
            idleRows={ownCompanyRows}
            restOn="input"
            invalid={nameError !== undefined}
            ariaLabel={t("editor.field.companyName")}
            inputClassName="h-control"
            data-testid="work-form-name"
          />
          {nameError !== undefined && nameError !== null ? (
            <span className="mt-1 block text-error-text text-sub">{nameError}</span>
          ) : null}
        </div>
        <Field
          label={t("editor.field.position")}
          required={isRequiredProfileField("work", "position")}
          error={positionError}
        >
          <Input
            value={position}
            invalid={positionError !== undefined}
            onChange={(event) => {
              positionLive.markEdited();
              setPosition(event.target.value);
            }}
            data-testid="work-form-position"
          />
        </Field>
        <Field label={t("editor.field.department")} error={fieldErrors.fieldErrorOf("department")}>
          <Input
            value={department}
            invalid={fieldErrors.fieldErrorOf("department") !== undefined}
            onChange={(event) => setDepartment(event.target.value)}
            placeholder={t("editor.field.departmentPlaceholder")}
            data-testid="work-form-department"
          />
        </Field>
        <Field
          label={t("editor.field.employmentType")}
          error={fieldErrors.fieldErrorOf("employmentType")}
        >
          <Select
            value={employmentType}
            invalid={fieldErrors.fieldErrorOf("employmentType") !== undefined}
            onChange={(event) => setEmploymentType(event.target.value)}
            data-testid="work-form-employment"
          >
            {initial !== undefined && initial.employmentType === undefined ? (
              <option value="">{t("editor.unset")}</option>
            ) : null}
            {EMPLOYMENT_TYPE_ORDER.map((value) => (
              <option key={value} value={value}>
                {employmentLabels[value]}
              </option>
            ))}
          </Select>
        </Field>
      </div>
      <PeriodFields
        value={period}
        onChange={setPeriod}
        currentLabel={t("editor.period.currentWork")}
        testIdPrefix="work-form"
      />
      {/*
       * Keep the beautify button outside the label to avoid nested interactive
       * content, so this field wires `htmlFor` directly instead of using Field.
       * The row wraps: where the label and the button do not fit on one line
       * the button moves below the label, on the left, and stays one line (D-324).
       */}
      <div>
        <div className="mb-1 flex flex-wrap items-baseline justify-between gap-2">
          <label
            htmlFor={summaryId}
            className="text-fg-muted text-meta"
            data-testid="work-form-achievements-label"
          >
            {t("editor.field.achievements")}
          </label>
          <RewriteButton control={rewrite} testId="work-form-beautify" />
        </div>
        <Textarea
          id={summaryId}
          value={summary}
          onChange={(event) => setSummary(event.target.value)}
          placeholder={t("editor.field.achievementsPlaceholder")}
          // Prevent in-flight typing from being silently overwritten by the
          // returned rewrite; undo can restore only the submitted value.
          readOnly={rewrite.busy}
          data-testid="work-form-summary"
        />
      </div>
    </EntryFormShell>
  );
}

interface WorkGroup {
  name: string;
  items: Array<{ entry: WorkEntry; index: number }>;
}

/** Consecutive entries with the same `name` form one company group. */
export function groupConsecutiveByName(entries: readonly WorkEntry[]): WorkGroup[] {
  const groups: WorkGroup[] = [];
  for (const [index, entry] of entries.entries()) {
    const last = groups[groups.length - 1];
    if (last !== undefined && last.name === entry.name) {
      last.items.push({ entry, index });
    } else {
      groups.push({ name: entry.name, items: [{ entry, index }] });
    }
  }
  return groups;
}

type AddingState = { index: number; insert: boolean; prefillName?: string; group?: number };

/** Identifies a rewrite target by title, company, and period. */
export function rewriteTargetLabel(t: TFunction, entry: WorkEntry): string {
  const period = periodText(t, entry.startDate, entry.endDate);
  return [entry.position, entry.name, period]
    .filter((part): part is string => part !== undefined && part !== "")
    .join(t("profile:editor.metaSeparator"));
}

/**
 * Appends a user-provided fact to achievements with a newline and no AI
 * composition in between.
 */
export function appendFactLine(summary: string | undefined, line: string): string {
  return summary === undefined || summary === "" ? line : `${summary}\n${line}`;
}

/** One pending rewrite draft. Client-only; the draft is never persisted. */
export type WorkRewriteDraft = { text: string; instruction: string };

/**
 * Pending rewrite shown beneath its entry with the same apply, edit, and exclude
 * actions as import review. Reusing `DraftActs` keeps labels and test IDs aligned.
 */
export function WorkRewriteDraftCard({
  draft,
  index,
  busy,
  onApply,
  onEdit,
  onDismiss,
}: {
  draft: WorkRewriteDraft;
  index: number;
  busy: boolean;
  onApply: () => void;
  onEdit: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation("rewrite");
  return (
    <div className={DRAFT_CARD_CLASSES} data-testid={`work-rewrite-draft-${index}`}>
      <p className="m-0 whitespace-pre-wrap text-body">
        {t("panel.draftLead", { text: draft.text })}
      </p>
      <DraftSourceLine
        text={t("panel.draftNote", { instruction: draft.instruction })}
        testId={`work-rewrite-draft-${index}-note`}
      />
      <DraftActs
        entryKey={`rewrite-${index}`}
        busy={busy}
        onApply={onApply}
        onEdit={onEdit}
        onDismiss={onDismiss}
      />
    </div>
  );
}

/**
 * Rewrite panel with a target selector, insert-type preset chips over one
 * free-form instruction, and the shared `rewrite-field` seam in draft mode.
 * Empty achievements are not eligible. Success creates a pending draft rather
 * than replacing confirmed text. A `fact_needed` response stays inside the
 * panel, and user-provided facts persist through the normal `upsert-entry`
 * choke point.
 */
export function WorkRewritePanel({
  entries,
  version,
  onDraft,
  onClose,
}: {
  entries: readonly WorkEntry[];
  version: number;
  onDraft: (index: number, draft: WorkRewriteDraft) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation("rewrite");
  // Default to the first entry with achievements because empty entries are disabled.
  const firstUsable = entries.findIndex((entry) => (entry.summary ?? "") !== "");
  const defaultTarget = firstUsable === -1 ? 0 : firstUsable;
  const [target, setTarget] = useState(defaultTarget);
  const { instruction, setInstruction, trimmed, inputRef, insert } = useInstructionField();
  const dirtyState = useProfileDirtyState();
  const [factAsk, setFactAsk] = useState<{ question: string; index: number } | null>(null);
  const lastCompositionEnd = useRef<number | null>(null);
  // The in-flight submission's target + instruction: the pickup must land on
  // what was SUBMITTED even if the user retargets while the LLM is thinking.
  const submittedRef = useRef<{ index: number; instruction: string }>({
    index: 0,
    instruction: "",
  });
  const control = useRewriteField({
    field: "work.summary",
    value: entries[target]?.summary ?? "",
    onReplace: (text) =>
      onDraft(submittedRef.current.index, {
        text,
        instruction: submittedRef.current.instruction,
      }),
    action: "/profile",
    mode: "draft",
    onFactNeeded: (question) => setFactAsk({ question, index: submittedRef.current.index }),
  });
  const runRef = useRef<HTMLButtonElement>(null);
  // The card was asked for by a rewrite send, so once it leaves — the fact
  // added or put off — focus goes back to Request the rewrite, or to the
  // instruction field while that button cannot be pressed (D-246).
  const closeFactAsk = () => {
    setFactAsk(null);
    placeUnheldFocusAfterBeat(() => {
      const run = runRef.current;
      return run !== null && !run.disabled ? run : inputRef.current;
    });
  };
  const factIntent = useProfileIntent({ onOk: closeFactAsk });
  // Same index-keying guard as the section's drafts: a list-shape mutation
  // while the panel is open would point the fact-ask card (and the target
  // select) at the wrong entry — drop the card and re-derive the target.
  const prevEntryCountRef = useRef(entries.length);
  useEffect(() => {
    if (prevEntryCountRef.current === entries.length) return;
    prevEntryCountRef.current = entries.length;
    setFactAsk(null);
    const usable = entries.findIndex((entry) => (entry.summary ?? "") !== "");
    const rederivedTarget = usable === -1 ? 0 : usable;
    setTarget(rederivedTarget);
  }, [entries]);
  const run = () => {
    if (trimmed === "" || control.disabled) return;
    submittedRef.current = { index: target, instruction: trimmed };
    setFactAsk(null);
    control.instructed(trimmed);
  };
  const addFact = (line: string) => {
    if (factAsk === null) return;
    const entry = entries[factAsk.index];
    if (entry === undefined) return;
    factIntent.submit({
      _action: "upsert-entry",
      section: "work",
      index: String(factAsk.index),
      entry: JSON.stringify(prune({ ...entry, summary: appendFactLine(entry.summary, line) })),
      expectedVersion: String(version),
      // The entry the line is added to, found by value.
      snapshot: JSON.stringify(entry),
    });
  };
  return (
    <div
      className="flex flex-col gap-3 rounded-input border border-border-soft p-3"
      data-testid="work-rewrite-panel"
      data-profile-dirty-scope="work-rewrite-instruction"
    >
      <Field label={t("panel.target")}>
        <Select
          value={String(target)}
          onChange={(event) => setTarget(Number(event.target.value))}
          data-testid="work-rewrite-target"
        >
          {entries.map((entry, index) => (
            <option
              // biome-ignore lint/suspicious/noArrayIndexKey: index keys mirror the section's entry addressing (upsert-entry).
              key={index}
              value={index}
              // Empty achievements provide no rewrite material.
              disabled={(entry.summary ?? "") === ""}
            >
              {rewriteTargetLabel(t, entry)}
            </option>
          ))}
        </Select>
      </Field>
      <RewritePresetChips
        presets={REWRITE_PRESET_KEYS}
        onInsert={(label) => {
          dirtyState?.markDirty("work-rewrite-instruction");
          insert(label);
        }}
        testIdPrefix="work-rewrite"
      />
      <Field label={t("instruction.label")}>
        <Input
          ref={inputRef}
          value={instruction}
          placeholder={t("instruction.placeholder")}
          aria-describedby={trimmed === "" ? "work-rewrite-empty-hint" : undefined}
          onChange={(event) => setInstruction(event.target.value)}
          onCompositionEnd={() => {
            lastCompositionEnd.current = Date.now();
          }}
          onKeyDown={(event) => {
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
          data-testid="work-rewrite-instruction"
        />
      </Field>
      {trimmed === "" ? <InstructionEmptyHint id="work-rewrite-empty-hint" /> : null}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          // A visible instruction is what promotes the run to the solid face.
          variant={trimmed === "" ? "outline" : "solid"}
          size="sm"
          disabled={control.disabled || trimmed === ""}
          busy={control.busy}
          onClick={run}
          ref={runRef}
          data-testid="work-rewrite-run"
        >
          {t("panel.run")}
        </Button>
        <Button variant="ghost" size="sm" onClick={onClose} data-testid="work-rewrite-cancel">
          {t("panel.cancel")}
        </Button>
      </div>
      {factAsk === null ? null : (
        <FactAskCard
          question={factAsk.question}
          busy={factIntent.busy}
          onAdd={addFact}
          onLater={closeFactAsk}
          testId="work-rewrite-fact-ask"
        />
      )}
    </div>
  );
}

function hasWorkForm(editing: number | null, adding: AddingState | null) {
  return editing !== null || adding !== null;
}

/**
 * Groups consecutive roles by company with aggregate tenure and entry-level
 * edit/delete. Adding a role from a group prefills the company and inserts after
 * that group so its entries remain consecutive.
 */
export function WorkSection({
  entries,
  version,
  verification,
  statusChip,
  onRewriteDraftChange,
}: {
  entries: readonly WorkEntry[];
  version: number;
  verification?: Record<string, ClaimTrustBadge>;
  /** Optional section-header status chip. */
  statusChip?: ReactNode;
  /** Reports pending rewrite state to the parent status chip. */
  onRewriteDraftChange?: (hasPending: boolean) => void;
}) {
  const { t } = useTranslation("profile");
  const [editing, setEditing] = useState<number | null>(null);
  const [adding, setAdding] = useState<AddingState | null>(null);
  const deletion = useEntryDeletion("work", entries);
  const employmentLabels = profileEmploymentTypeLabels(t);
  const groups = groupConsecutiveByName(entries);
  // Keep at most one client-only rewrite draft per entry; rerunning replaces it.
  const [rewriting, setRewriting] = useState(false);
  const [drafts, setDrafts] = useState<Record<number, WorkRewriteDraft>>({});
  const dirtyState = useProfileDirtyState();
  const canReplaceEditor = () =>
    (editing === null && adding === null) ||
    dirtyState === null ||
    dirtyState.confirmDiscard("work-form");
  // Cancel retains an edit prefill; successful save clears the now-stale draft.
  const [editPrefill, setEditPrefill] = useState<string | null>(null);
  const clearDraft = (index: number) => setDrafts(({ [index]: _removed, ...rest }) => rest);
  const applyingDraftRef = useRef<{ index: number; draft: WorkRewriteDraft } | null>(null);
  const draftApply = useProfileIntent({
    scope: "work-rewrite-drafts",
    onOk: () => {
      const applied = applyingDraftRef.current;
      applyingDraftRef.current = null;
      if (applied === null) return;
      const unchanged = drafts[applied.index] === applied.draft;
      const siblingRemains = Object.keys(drafts).some((index) => Number(index) !== applied.index);
      if (unchanged) clearDraft(applied.index);
      // useProfileIntent clears the shared draft scope for the completed
      // write. Any sibling client draft is still unsaved, so re-arm it from
      // this response effect (never from a React state updater).
      if (!unchanged || siblingRemains) dirtyState?.markDirty("work-rewrite-drafts");
    },
  });
  const applyDraft = (index: number) => {
    const entry = entries[index];
    const draft = drafts[index];
    if (entry === undefined || draft === undefined) return;
    applyingDraftRef.current = { index, draft };
    draftApply.submit({
      _action: "upsert-entry",
      section: "work",
      index: String(index),
      entry: JSON.stringify(prune({ ...entry, summary: draft.text })),
      expectedVersion: String(version),
      // The entry the draft was written for, found by value.
      snapshot: JSON.stringify(entry),
    });
  };
  const editDraft = (index: number) => {
    const draft = drafts[index];
    if (draft === undefined) return;
    if (!canReplaceEditor()) return;
    setAdding(null);
    setEditPrefill(draft.text);
    setEditing(index);
  };
  // Drafts are index-keyed, so insertion or deletion could attach one to the
  // wrong entry and overwrite unrelated achievements. Clear client rewrite state
  // whenever the entry count changes; indices are stable between such mutations.
  const entryCount = entries.length;
  const prevEntryCountRef = useRef(entryCount);
  useEffect(() => {
    if (prevEntryCountRef.current === entryCount) return;
    prevEntryCountRef.current = entryCount;
    setDrafts({});
  }, [entryCount]);
  const hasPendingDrafts = Object.keys(drafts).length > 0;
  const hadPendingDraftsRef = useRef(false);
  useEffect(() => {
    onRewriteDraftChange?.(hasPendingDrafts);
    if (hadPendingDraftsRef.current && !hasPendingDrafts) {
      dirtyState?.markSaved("work-rewrite-drafts");
    }
    hadPendingDraftsRef.current = hasPendingDrafts;
  }, [hasPendingDrafts, onRewriteDraftChange, dirtyState]);
  const closeRewritePanel = () => {
    if (dirtyState?.confirmDiscard("work-rewrite-instruction") === false) return;
    setRewriting(false);
  };
  const requestDelete = (args: {
    index: number;
    entry: object;
    label: string;
    version: number;
  }) => {
    if (
      (hasWorkForm(editing, adding) && !canReplaceEditor()) ||
      (hasPendingDrafts && dirtyState?.confirmDiscard("work-rewrite-drafts") === false) ||
      (rewriting && dirtyState?.confirmDiscard("work-rewrite-instruction") === false)
    )
      return;
    // Work forms, rewrite targets, and drafts all use positional addressing.
    // Discard them explicitly before deletion so an index shift cannot apply
    // stale client state to a different employment record.
    setEditing(null);
    setAdding(null);
    setEditPrefill(null);
    setDrafts({});
    setRewriting(false);
    deletion.requestDelete(args);
  };

  const roleDisplay = (entry: WorkEntry, index: number) => {
    const draft = drafts[index];
    const meta = [
      entry.employmentType === undefined ? undefined : employmentLabels[entry.employmentType],
      entry.department,
    ]
      .filter((part) => part !== undefined && part !== "")
      .join(t("editor.metaSeparator"));
    const period = periodText(t, entry.startDate, entry.endDate);
    return (
      <div
        className="flex flex-col gap-1 border-border-soft border-l-2 pl-4"
        data-testid={`work-entry-${index}`}
      >
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span
            className="wrap-anywhere font-semibold text-body text-fg"
            data-testid={`work-entry-${index}-position`}
          >
            {entry.position}
          </span>
          {meta === "" ? null : <span className="text-fg-muted text-sub">{meta}</span>}
          {period === undefined ? null : (
            <span className="text-fg-faint text-sub" data-testid={`work-entry-${index}-period`}>
              {period}
            </span>
          )}
        </div>
        {entry.summary === undefined ? null : <p className="m-0 text-body">{entry.summary}</p>}
        <div className="flex flex-wrap items-center gap-2">
          <EntryBadge
            entry={entry}
            badge={verification?.[`/work/${index}`]}
            testId={`work-trust-${index}`}
          />
          <Button
            size="sm"
            onClick={() => {
              if (!canReplaceEditor()) return;
              setAdding(null);
              setEditPrefill(null);
              setEditing(index);
            }}
            data-testid={`work-edit-${index}`}
          >
            {t("editor.entry.edit")}
          </Button>
          <Button
            size="sm"
            disabled={draftApply.busy}
            onClick={() =>
              requestDelete({
                index,
                entry,
                label: `${entry.name} ${entry.position}`.trim(),
                version,
              })
            }
            data-testid={`work-remove-${index}`}
          >
            {t("common:action.delete")}
          </Button>
        </div>
        {/*
         * Show a rewrite draft beneath confirmed text without replacing it.
         * DraftActs provides the same three operations as import review.
         */}
        {draft === undefined ? null : (
          <WorkRewriteDraftCard
            draft={draft}
            index={index}
            busy={draftApply.busy}
            onApply={() => applyDraft(index)}
            onEdit={() => editDraft(index)}
            onDismiss={() => clearDraft(index)}
          />
        )}
      </div>
    );
  };

  return (
    <section className={SECTION_CLASSES} id="section-work" data-testid="section-work">
      <div className={SECTION_HEAD_CLASSES}>
        <h2 className={SECTION_TITLE_CLASSES}>{t("editor.section.work")}</h2>
        {statusChip}
      </div>
      {groups.map((group, groupIndex) => {
        const tenure = tenureText(
          t,
          group.items.map((item) => item.entry),
        );
        const lastItem = group.items[group.items.length - 1];
        const afterGroup = (lastItem as { index: number }).index + 1;
        return (
          <div
            className="flex flex-col gap-2"
            // biome-ignore lint/suspicious/noArrayIndexKey: groups are re-derived from the entry list on every render; a group's only identity is where it falls in that sequence.
            key={groupIndex}
            data-testid={`work-group-${groupIndex}`}
          >
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <h3
                className="wrap-anywhere m-0 font-semibold text-body text-fg"
                data-testid={`work-group-${groupIndex}-name`}
              >
                {group.name}
              </h3>
              {tenure === undefined ? null : (
                <span
                  className="text-fg-faint text-sub"
                  data-testid={`work-group-${groupIndex}-tenure`}
                >
                  {tenure}
                </span>
              )}
            </div>
            {group.items.map(({ entry, index }) => {
              if (deletion.isHidden(index)) return null;
              if (editing === index) {
                return (
                  <WorkEntryForm
                    key={index}
                    initial={entry}
                    index={index}
                    version={version}
                    sectionLength={entries.length}
                    prefillSummary={editPrefill ?? undefined}
                    companyNameCandidates={entries
                      .filter((_, other) => other !== index)
                      .map((other) => other.name)}
                    onClose={() => {
                      setEditing(null);
                      setEditPrefill(null);
                      // A form opened from a draft returns to that draft's
                      // Edit, or to the row's once the save took the draft.
                      returnToEntryFormDoor(
                        editPrefill === null
                          ? [`work-edit-${index}`]
                          : [`import-edit-rewrite-${index}`, `work-edit-${index}`],
                      );
                    }}
                    // Saving clears the stale rewrite draft; cancel leaves it available.
                    onSaved={() => clearDraft(index)}
                  />
                );
              }
              return <div key={index}>{roleDisplay(entry, index)}</div>;
            })}
            {adding?.group === groupIndex ? (
              <WorkEntryForm
                index={adding.index}
                version={version}
                insert={adding.insert}
                prefillName={adding.prefillName}
                companyNameCandidates={entries.map((entry) => entry.name)}
                onClose={() => {
                  setAdding(null);
                  returnToEntryFormDoor([`work-group-${groupIndex}-add-role`]);
                }}
              />
            ) : (
              <div>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    if (!canReplaceEditor()) return;
                    setEditing(null);
                    setAdding({
                      index: afterGroup,
                      insert: true,
                      prefillName: group.name,
                      group: groupIndex,
                    });
                  }}
                  data-testid={`work-group-${groupIndex}-add-role`}
                >
                  {t("editor.work.addRole")}
                </Button>
              </div>
            )}
          </div>
        );
      })}
      {adding !== null && adding.group === undefined ? (
        <WorkEntryForm
          index={adding.index}
          version={version}
          insert={false}
          companyNameCandidates={entries.map((entry) => entry.name)}
          onClose={() => {
            setAdding(null);
            returnToEntryFormDoor(["work-add"]);
          }}
        />
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={() => {
              if (!canReplaceEditor()) return;
              setEditing(null);
              setAdding({ index: entries.length, insert: false });
            }}
            data-testid="work-add"
          >
            {entries.length === 0 ? t("editor.add.first") : t("editor.add.work")}
          </Button>
          {entries.length > 0 ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                if (rewriting) closeRewritePanel();
                else setRewriting(true);
              }}
              data-testid="work-rewrite-open"
            >
              {t("rewrite:panel.open")}
            </Button>
          ) : null}
        </div>
      )}
      {rewriting && entries.length > 0 ? (
        <WorkRewritePanel
          entries={entries}
          version={version}
          onDraft={(index, draft) => {
            dirtyState?.markDirty("work-rewrite-drafts");
            setDrafts((current) => ({ ...current, [index]: draft }));
          }}
          onClose={closeRewritePanel}
        />
      ) : null}
    </section>
  );
}
