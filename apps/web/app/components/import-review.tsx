import type {
  CandidateProfile,
  EntrySection,
  ImportReview,
  ImportReviewBasicsValue,
  ImportReviewConflict,
  ImportReviewLabelDraft,
  ImportReviewLinkDraft,
  ImportReviewNameDraft,
  ImportReviewNewEntry,
  ImportReviewSummaryDraft,
  ImportReviewUrlDraft,
} from "@matchwire/schema";
import { ENTRY_SECTIONS_ORDER, languageName, normalizeSkillTerm } from "@matchwire/schema";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher, useRevalidator } from "react-router";
import type { ImportApplyItem, ImportFieldPick } from "../import-tray.server";
import { isTransportFailed, type TransportFailed } from "../lib/transport-failure";
import { returnToEntryFormDoor } from "./entry-form-door";
import {
  ConflictChoiceFieldset,
  DRAFT_CARD_CLASSES,
  DraftActs,
  DraftSourceLine,
  DraftValueChoiceFieldset,
} from "./import-draft-parts";
import {
  AwardEntryForm,
  CertificateEntryForm,
  EducationEntryForm,
  ExtraEntryForm,
  LanguageEntryForm,
  SkillEntryForm,
} from "./profile-editor";
import type { ProfileIntentFailure } from "./profile-entry-form";
import { InstructedRewrite, REWRITE_PRESET_KEYS, useRewriteField } from "./rewrite-parts";
import { WorkEntryForm } from "./profile-work-section";
import { useAnswerInPlace } from "./ui/answer-in-place-focus";
import { LIST_FRAME_PROPS, watchAnswerPressed } from "./ui/answer-leave-focus";
import { Banner } from "./ui/banner";
import { Button } from "./ui/button";
import { Chip } from "./ui/chip";
import { OVERLAY_OPEN_FOCUS_DELAY } from "./ui/overlay-open-focus-delay";

/**
 * Section-by-section diff between stored drafts and the current document. New
 * entries can apply directly; conflicts default each field to its current value;
 * exact duplicates are omitted. Editing opens the real prefilled form. Apply
 * requests send only keys and choices, and the server reconstructs values from
 * stored drafts. Conflict chips stay neutral because explicit confirmation is
 * the decisive action. A page-top row bulk-applies every new draft plus every
 * fill-the-blank basics draft (and can bulk-dismiss everything) across
 * sections; conflicts and overwrite headline proposals stay hand-resolved.
 *
 * One send closes every hand of the review, and only the pressed one spins and
 * keeps the focus — through every request of a bulk hand. Each section and
 * the review itself are named frames: once the answered card has left, a
 * focus nobody holds goes to its section, to the review when the section left
 * with it, and to the page's heading when the review did
 * (`ui/answer-leave-focus.ts`).
 */

/** Finds a named element inside `box` by value: a draft's key carries quotes, so not by a selector. */
function namedIn(box: HTMLElement | null, testId: string): HTMLElement | null {
  for (const named of box?.querySelectorAll<HTMLElement>("[data-testid]") ?? []) {
    if (named.dataset.testid === testId) return named;
  }
  return null;
}

/**
 * Restoring the original wording removes the notice and button. The card
 * says what it said before the spelling was taken up. Its name takes a focus
 * nobody holds one opening beat later; the next Tab is the hand that came back.
 */
function spellingTakenBack(hand: HTMLElement): void {
  if (document.activeElement !== hand) return;
  const card = hand.closest("li");
  OVERLAY_OPEN_FOCUS_DELAY(() => {
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    namedIn(card, "import-draft-entry-title")?.focus({ preventScroll: true });
  });
}

/** A section of drafts, and the review around them, as frames a focus lands on. */
const FRAME_CLASSES = "flex flex-col outline-none";

const FIELD_LABEL_KEYS: Record<EntrySection, Record<string, string>> = {
  work: {
    name: "editor.field.companyName",
    position: "editor.field.position",
    department: "editor.field.department",
    startDate: "editor.period.start",
    endDate: "editor.period.end",
    summary: "editor.field.achievements",
    employmentType: "editor.field.employmentType",
  },
  education: {
    institution: "editor.field.institution",
    area: "editor.field.area",
    studyType: "editor.field.studyType",
    startDate: "editor.period.start",
    endDate: "editor.period.end",
  },
  skills: { name: "editor.field.skillName", proficiency: "editor.field.proficiency" },
  languages: {
    language: "editor.field.language",
    fluency: "editor.field.level",
  },
  certificates: {
    name: "editor.field.certificateName",
    // Certificate date maps to the year-only selector and uses the same legend.
    date: "editor.field.certificateYear",
    issuer: "editor.field.issuer",
  },
  awards: {
    title: "editor.field.awardTitle",
    date: "editor.field.awardDate",
    awarder: "editor.field.awarder",
  },
  publications: {
    name: "editor.field.extraTitle",
    url: "editor.field.link",
  },
  projects: {
    name: "editor.field.extraTitle",
    url: "editor.field.link",
  },
  volunteer: {
    organization: "editor.field.extraTitle",
    url: "editor.field.link",
  },
};

const TITLE_FIELDS: Record<EntrySection, string> = {
  work: "name",
  education: "institution",
  skills: "name",
  languages: "language",
  certificates: "name",
  awards: "title",
  publications: "name",
  projects: "name",
  volunteer: "organization",
};

type ReviewData = { ok: true; version?: number } | ProfileIntentFailure;

/** One apply request carries at most this many items (`importApplyItemsSchema`). */
const APPLY_CHUNK_LIMIT = 100;
/** One dismiss request carries at most this many items, each with at most this
 * many keys (`importDismissItemsSchema`); past either bound the server 400s. */
const DISMISS_ITEMS_LIMIT = 50;
const DISMISS_KEYS_LIMIT = 100;

type DismissItem = { sourceId: string; entryKeys: string[] };

/** The value-less basics apply intents (the server recomputes from stored drafts). */
type BasicsApplyAction =
  | "apply-import-name"
  | "apply-import-label"
  | "apply-import-summary"
  | "apply-import-url";

/**
 * One request of a bulk apply: an `apply-import-entries` chunk, one basics
 * intent, or one link card's `apply-import-link` (named by its sentinel
 * entryKey — no value rides the wire). The drain sends them
 * serially, threading each response's version.
 */
type ApplySubmission =
  | { kind: "entries"; items: ImportApplyItem[] }
  | { kind: "basics"; action: BasicsApplyAction }
  | { kind: "link"; entryKey: string };

/** The submit body of one bulk-apply submission, minus its expectedVersion. */
function applySubmissionBody(submission: ApplySubmission): Record<string, string> {
  if (submission.kind === "entries") {
    return { _action: "apply-import-entries", items: JSON.stringify(submission.items) };
  }
  if (submission.kind === "link") {
    return { _action: "apply-import-link", entryKey: submission.entryKey };
  }
  return { _action: submission.action };
}

/** Split dismiss items so every request fits both of the schema's bounds. */
function dismissChunks(items: readonly DismissItem[]): DismissItem[][] {
  const bounded: DismissItem[] = [];
  for (const item of items) {
    for (let start = 0; start < item.entryKeys.length; start += DISMISS_KEYS_LIMIT) {
      bounded.push({
        sourceId: item.sourceId,
        entryKeys: item.entryKeys.slice(start, start + DISMISS_KEYS_LIMIT),
      });
    }
  }
  const chunks: DismissItem[][] = [];
  for (let start = 0; start < bounded.length; start += DISMISS_ITEMS_LIMIT) {
    chunks.push(bounded.slice(start, start + DISMISS_ITEMS_LIMIT));
  }
  return chunks;
}

function entryTitle(section: EntrySection, entry: Record<string, unknown>): string {
  const title = entry[TITLE_FIELDS[section]];
  const parts = [typeof title === "string" ? title : ""];
  if (section === "work" && typeof entry.position === "string") parts.push(entry.position);
  return parts.filter((part) => part !== "").join(" — ");
}

function entryMeta(entry: Record<string, unknown>, separator: string): string {
  const start = typeof entry.startDate === "string" ? entry.startDate : "";
  const end = typeof entry.endDate === "string" ? entry.endDate : "";
  if (start === "" && end === "") return "";
  return `${start} ${separator} ${end}`.trim();
}

/** Per-card instructed rewrite that changes only client-side draft text. */
function DraftInstructedRewrite({
  entryKey,
  value,
  onReplace,
}: {
  entryKey: string;
  value: string;
  onReplace: (next: string) => void;
}) {
  const control = useRewriteField({
    field: "import.draft.summary",
    value,
    onReplace,
    action: "/profile",
  });
  // Use the same three preset chips as the work panel. `fact_needed` falls
  // back to the question toast; the request card remains in the work panel.
  return (
    <InstructedRewrite
      control={control}
      testId={`import-rewrite-${entryKey}`}
      presets={REWRITE_PRESET_KEYS}
    />
  );
}

function hasBulkApplyDrafts(
  review: ImportReview,
  basicsApplyChain: ApplySubmission[],
  linksApplyChain: ApplySubmission[],
) {
  return review.news.length > 0 || basicsApplyChain.length > 0 || linksApplyChain.length > 0;
}

export function ImportReviewPanel({
  review,
  reviewCounts,
  profile,
  version,
  skillAlignments = {},
  onEditSummary,
  onEditLabel,
  onEditName,
}: {
  review: ImportReview;
  reviewCounts: { drafts: number; conflicts: number };
  profile: CandidateProfile;
  version: number;
  /**
   * NEW skill drafts' community-spelling suggestions:
   * `entryKey → skill_terms.display`, loader-computed (k-threshold enforced
   * server-side). Applying one is a hand decision — the click only sets a
   * client-side name override, and the default paths stay verbatim.
   */
  skillAlignments?: Record<string, string>;
  /** Edit before applying on the summary card: prefill the basics editor. */
  onEditSummary?: (draft: { value: string; sourceIds: string[] }) => void;
  /** Edit before applying on the headline card: the label mirror. */
  onEditLabel?: (draft: { value: string; sourceIds: string[] }) => void;
  /** Edit before applying on the name card: the name mirror. */
  onEditName?: (draft: { value: string; sourceIds: string[] }) => void;
}) {
  const { t, i18n } = useTranslation("profile");
  const { t: ti } = useTranslation("import");
  // Display-only mapping: the schema's language-name table resolves a
  // stored ISO 639-1 code to its locale-appropriate name — the same path the
  // applied profile uses — and an unknown code falls back to the code
  // itself. Picks and applied values stay codes (the save contract is untouched).
  const languageNameOf = (code: string) => languageName(code, i18n.language);
  const cardTitle = (section: EntrySection, entry: Record<string, unknown>) =>
    section === "languages" && typeof entry.language === "string"
      ? languageNameOf(entry.language)
      : entryTitle(section, entry);
  const optionDisplay = (section: EntrySection, field: string, value: string) =>
    section === "languages" && field === "language" ? languageNameOf(value) : value;
  const apply = useFetcher<ReviewData | TransportFailed>();
  const dismiss = useFetcher<ReviewData | TransportFailed>();
  const revalidator = useRevalidator();
  const { revalidate } = revalidator;
  // conflict entryKey → field → chosen side (current, or an option position);
  // current is always the default.
  const [conflictChoices, setConflictChoices] = useState<
    Record<string, Record<string, "current" | number>>
  >({});
  // news entryKey → variant field → chosen option position (0 = canonical default).
  const [variantChoices, setVariantChoices] = useState<Record<string, Record<string, number>>>({});
  // basics sentinel key → chosen value position (0 = canonical default).
  const [basicsChoices, setBasicsChoices] = useState<Record<string, number>>({});
  // entryKey → instructed-rewrite override of the draft summary text.
  const [summaryOverrides, setSummaryOverrides] = useState<Record<string, string>>({});
  // entryKey → accepted spelling-alignment override of the draft skill name. Keep it client-only, so
  // the bulk paths (which recompute from STORED drafts) never see it.
  const [nameOverrides, setNameOverrides] = useState<Record<string, string>>({});
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const applyPendingRef = useRef(false);
  // Submissions beyond the first of a bulk apply (entry chunks and basics
  // intents alike), drained one request at a time.
  const applyQueueRef = useRef<ApplySubmission[]>([]);
  const dismissQueueRef = useRef<DismissItem[][]>([]);
  // A dismiss still has a request to send or to hear from: the fetcher idles
  // between two requests of one bulk dismiss.
  const dismissPendingRef = useRef(false);
  // The hand whose press the sends in flight answer, until the last of them
  // has been heard and the review is idle again.
  const [pressedHand, setPressedHand] = useState<string | null>(null);
  // The edit form's save closes it and takes the card away: its close does
  // not go back to the door.
  const savedCloseRef = useRef(false);
  const [failure, setFailure] = useState<ProfileIntentFailure | null>(null);
  const headingId = useId();
  const reviewRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (dismiss.state !== "idle" || dismiss.data === undefined) return;
    if (isTransportFailed(dismiss.data)) {
      // Cut off before the verdict: not a refusal of ours to show — the
      // page's Banner says it, and the pressed hand is the retry (D-248).
      dismissQueueRef.current = [];
      dismissPendingRef.current = false;
      setFailure(null);
      return;
    }
    if (!("ok" in dismiss.data)) {
      dismissQueueRef.current = [];
      dismissPendingRef.current = false;
      setFailure(dismiss.data);
      return;
    }
    const [nextChunk, ...rest] = dismissQueueRef.current;
    if (nextChunk === undefined) {
      dismissPendingRef.current = false;
      setFailure(null);
      return;
    }
    dismissQueueRef.current = rest;
    dismiss.submit(
      { _action: "dismiss-import-entries", items: JSON.stringify(nextChunk) },
      { method: "post", action: "/profile" },
    );
  }, [dismiss.state, dismiss.data, dismiss.submit]);

  useEffect(() => {
    if (apply.state === "submitting" || apply.data === undefined || !applyPendingRef.current) {
      return;
    }
    applyPendingRef.current = false;
    if (isTransportFailed(apply.data)) {
      // The same posture as the dismiss: the page's Banner speaks, the
      // pressed hand stays, and a bulk apply's tail is dropped so the resend
      // starts from the stored drafts again.
      applyQueueRef.current = [];
      setFailure(null);
      return;
    }
    if ("ok" in apply.data) {
      // Continue a bulk apply beyond its first request: each follow-up
      // submission carries the version the previous response returned.
      const [next, ...rest] = applyQueueRef.current;
      if (next !== undefined) {
        applyQueueRef.current = rest;
        applyPendingRef.current = true;
        const expectedVersion = String(apply.data.version ?? version);
        apply.submit(
          { ...applySubmissionBody(next), expectedVersion },
          { method: "post", action: "/profile" },
        );
        return;
      }
      setFailure(null);
      return;
    }
    applyQueueRef.current = [];
    setFailure(apply.data);
    // A conflict staled the page version this panel submits with; refresh the
    // loader data explicitly (React Router skips revalidation on 4xx) so the
    // retry carries the fresh version.
    if ("conflict" in apply.data && apply.data.conflict === true) revalidate();
  }, [apply.state, apply.data, apply.submit, revalidate, version]);

  const busy = apply.state !== "idle" || dismiss.state !== "idle";

  // After the two effects above, so the last answer of a bulk hand has been
  // heard by the time this one reads the refs. Read again at each answer: a
  // send cut off at once (a press made offline) can be answered without
  // `busy` having changed in between, and the hand would spin for good.
  const applyAnswer = apply.data;
  const dismissAnswer = dismiss.data;
  useEffect(() => {
    void applyAnswer;
    void dismissAnswer;
    if (!busy && !applyPendingRef.current && !dismissPendingRef.current) setPressedHand(null);
  }, [busy, applyAnswer, dismissAnswer]);

  // Choosing the existing spelling sends nothing. The button gives way to the
  // sentence that says what will be applied: the sentence takes the focus.
  const spellingAnswer = useAnswerInPlace();

  /** Call as a send is accepted: the hand spins, and its card is watched for leaving. */
  const press = (hand: string) => {
    setPressedHand(hand);
    watchAnswerPressed();
  };
  /** What the bulk hand named `hand` wears: only the pressed one spins. */
  const handFace = (hand: string) => ({
    busy: pressedHand === hand,
    disabled: busy || pressedHand === hand,
  });
  const sectionHeadingId = (section: string) => `${headingId}-${section}`;
  /** A section's box: a group named by its heading, and a frame a focus lands on. */
  const sectionFrame = (section: string) => ({
    role: "group",
    "aria-labelledby": sectionHeadingId(section),
    className: `${FRAME_CLASSES} gap-2`,
    "data-testid": `import-review-${section}`,
    ...LIST_FRAME_PROPS,
  });
  const pressedOn = (entryKey: string): "apply" | "dismiss" | undefined => {
    if (pressedHand === `apply:${entryKey}`) return "apply";
    return pressedHand === `dismiss:${entryKey}` ? "dismiss" : undefined;
  };

  // Re-submitting a shared fetcher aborts its in-flight request, so both
  // submit paths refuse while busy instead of relying on disabled buttons.
  const submitApplyQueue = (hand: string, submissions: ApplySubmission[]) => {
    if (busy) return;
    const [first, ...rest] = submissions;
    if (first === undefined) return;
    press(hand);
    applyQueueRef.current = rest;
    applyPendingRef.current = true;
    apply.submit(
      { ...applySubmissionBody(first), expectedVersion: String(version) },
      { method: "post", action: "/profile" },
    );
  };
  const submitApply = (hand: string, items: ImportApplyItem[]) => {
    if (items.length === 0) return;
    submitApplyQueue(hand, [{ kind: "entries", items }]);
  };
  /** Save a rewritten draft through the normal upsert-entry intent because
   * the client-only override cannot be recomputed from the stored draft. */
  const submitDirectUpsert = (args: {
    section: EntrySection;
    index: number;
    entry: Record<string, unknown>;
    sourceId: string;
    entryKey: string;
  }) => {
    // Same shared-fetcher hazard as `submitApply`: a second click on a
    // rewritten draft's Apply button would abort the in-flight request.
    if (busy) return;
    press(`apply:${args.entryKey}`);
    applyPendingRef.current = true;
    apply.submit(
      {
        _action: "upsert-entry",
        section: args.section,
        index: String(args.index),
        entry: JSON.stringify(args.entry),
        expectedVersion: String(version),
        // A new entry: placed, never written over one added elsewhere.
        insert: "1",
        importSourceId: args.sourceId,
        importEntryKey: args.entryKey,
      },
      { method: "post", action: "/profile" },
    );
  };
  const submitDismiss = (hand: string, items: DismissItem[]) => {
    if (busy || items.length === 0) return;
    // Same bounded-payload discipline as apply: split past the schema's caps
    // and drain the remainder one request at a time.
    const [first, ...rest] = dismissChunks(items);
    if (first === undefined) return;
    press(hand);
    dismissPendingRef.current = true;
    dismissQueueRef.current = rest;
    dismiss.submit(
      { _action: "dismiss-import-entries", items: JSON.stringify(first) },
      { method: "post", action: "/profile" },
    );
  };

  // Every standing basics draft (dismiss targets), and the bulk-apply chain
  // in the editor's row order (name → label → summary). An overwrite headline
  // proposal is dismissible in bulk (a dismiss never touches the document)
  // but excluded from every bulk apply — replacement stays a hand decision,
  // like conflicts. The url draft lives in the links section.
  const basicsDrafts = [review.name, review.label, review.summary].filter(
    (draft) => draft !== null,
  );
  const basicsApplyChain: ApplySubmission[] = [
    ...(review.name !== null ? [{ kind: "basics", action: "apply-import-name" } as const] : []),
    ...(review.label !== null && !review.label.overwrite
      ? [{ kind: "basics", action: "apply-import-label" } as const]
      : []),
    ...(review.summary !== null
      ? [{ kind: "basics", action: "apply-import-summary" } as const]
      : []),
  ];
  // The links section's drafts and bulk-apply chain: the basics.url card
  // (its existing intent unchanged) followed by every basics.profiles link
  // card, each an append — fill-the-blank-safe like the basics chain.
  const urlDraftCount = review.url === null ? 0 : 1;
  const linkDraftCount = urlDraftCount + review.links.length;
  const linksApplyChain: ApplySubmission[] = [
    ...(review.url !== null ? [{ kind: "basics", action: "apply-import-url" } as const] : []),
    ...review.links.map((card) => ({ kind: "link", entryKey: card.entryKey }) as const),
  ];

  // Page-top bulk actions: apply every unresolved new draft across sections
  // and sources, then every fill-the-blank basics draft and every link
  // draft, in one click (chunked only past the per-request item limit),
  // mirroring the section-footer semantics — conflicts and unclassified
  // drafts stay out (hand-resolved / dismiss-only).
  const applyAllDrafts = () => {
    if (busy) return;
    const items = review.news.map(newsItem);
    const chunks: ApplySubmission[] = [];
    for (let start = 0; start < items.length; start += APPLY_CHUNK_LIMIT) {
      chunks.push({ kind: "entries", items: items.slice(start, start + APPLY_CHUNK_LIMIT) });
    }
    submitApplyQueue("apply-all", [...chunks, ...basicsApplyChain, ...linksApplyChain]);
  };

  const addDismissKey = (bySource: Map<string, string[]>, sourceId: string, entryKey: string) => {
    bySource.set(sourceId, [...(bySource.get(sourceId) ?? []), entryKey]);
  };

  /** Fold every basics draft's sentinel key × every holding source into the map. */
  const collectBasicsKeys = (bySource: Map<string, string[]>) => {
    for (const draft of basicsDrafts) {
      for (const sourceId of draft.sourceIds) {
        addDismissKey(bySource, sourceId, draft.entryKey);
      }
    }
  };

  const collectLinkKeys = (bySource: Map<string, string[]>) => {
    if (review.url !== null) {
      for (const sourceId of review.url.sourceIds) {
        addDismissKey(bySource, sourceId, review.url.entryKey);
      }
    }
    for (const card of review.links) {
      for (const holder of card.holders) {
        addDismissKey(bySource, holder.sourceId, holder.entryKey);
      }
    }
  };

  const collectUnclassifiedKeys = (bySource: Map<string, string[]>) => {
    for (const card of review.unclassified) {
      for (const holder of card.holders) {
        addDismissKey(bySource, holder.sourceId, holder.entryKey);
      }
    }
  };

  const dismissAllDrafts = () => {
    const bySource = new Map<string, string[]>();
    for (const item of [...review.news, ...review.conflicts]) {
      // Dismiss the whole CARD: every holder's key on every holding source,
      // so no sibling source resurfaces the settled claim.
      for (const holder of item.holders) {
        addDismissKey(bySource, holder.sourceId, holder.entryKey);
      }
    }
    collectBasicsKeys(bySource);
    collectLinkKeys(bySource);
    collectUnclassifiedKeys(bySource);
    submitDismiss(
      "dismiss-all",
      Array.from(bySource, ([sourceId, entryKeys]) => ({ sourceId, entryKeys })),
    );
  };

  const dismissBasicsDrafts = () => {
    const bySource = new Map<string, string[]>();
    collectBasicsKeys(bySource);
    submitDismiss(
      "section-dismiss:basics",
      Array.from(bySource, ([sourceId, entryKeys]) => ({ sourceId, entryKeys })),
    );
  };

  const dismissLinkDrafts = () => {
    const bySource = new Map<string, string[]>();
    collectLinkKeys(bySource);
    submitDismiss(
      "section-dismiss:links",
      Array.from(bySource, ([sourceId, entryKeys]) => ({ sourceId, entryKeys })),
    );
  };

  const dismissUnclassifiedDrafts = () => {
    const bySource = new Map<string, string[]>();
    collectUnclassifiedKeys(bySource);
    submitDismiss(
      "section-dismiss:unclassified",
      Array.from(bySource, ([sourceId, entryKeys]) => ({ sourceId, entryKeys })),
    );
  };

  const conflictItem = (conflict: ImportReviewConflict): ImportApplyItem => {
    // A chosen option riding the card's OWN representative draft travels as a
    // legacy takeField; a sibling holder's value travels as a pick, by
    // reference (the server re-reads the value from that holder's draft).
    const takeFields: string[] = [];
    const picks: ImportFieldPick[] = [];
    for (const field of conflict.fields) {
      const side = conflictChoices[conflict.entryKey]?.[field.field] ?? "current";
      if (side === "current") continue;
      const option = field.options[side];
      if (option === undefined) continue;
      if (option.sourceId === conflict.sourceId && option.entryKey === conflict.entryKey) {
        takeFields.push(field.field);
      } else {
        picks.push({ field: field.field, sourceId: option.sourceId, entryKey: option.entryKey });
      }
    }
    return {
      kind: "conflict",
      sourceId: conflict.sourceId,
      entryKey: conflict.entryKey,
      index: conflict.index,
      takeFields,
      ...(picks.length > 0 && { picks }),
    };
  };

  /** The draft entry with any client-side rewrite/alignment override folded in. */
  const draftEntryOf = (
    entryKey: string,
    entry: Record<string, unknown>,
  ): Record<string, unknown> => {
    const summaryOverride = summaryOverrides[entryKey];
    const nameOverride = nameOverrides[entryKey];
    if (summaryOverride === undefined && nameOverride === undefined) return entry;
    return {
      ...entry,
      ...(summaryOverride !== undefined && { summary: summaryOverride }),
      ...(nameOverride !== undefined && { name: nameOverride }),
    };
  };

  const renderEditForm = (
    section: EntrySection,
    entryKey: string,
    sourceId: string,
    initial: Record<string, unknown>,
    index: number,
    /** The stored entry the save edits; `null` when it adds the draft. */
    opened: Record<string, unknown> | null,
    sectionLength: number,
  ) => {
    const props = {
      index,
      version,
      // A save takes the card away: the card is watched from the pressed
      // Save, and the close does not go back to a door about to leave.
      onSaved: () => {
        savedCloseRef.current = true;
        watchAnswerPressed();
      },
      onClose: () => {
        setEditingKey(null);
        if (savedCloseRef.current) {
          savedCloseRef.current = false;
          return;
        }
        returnToEntryFormDoor([
          () => namedIn(reviewRef.current, `import-edit-${entryKey}`),
          () => namedIn(reviewRef.current, `import-review-${section}`),
          () => reviewRef.current,
        ]);
      },
      extraFields: { importSourceId: sourceId, importEntryKey: entryKey },
      opened: opened as never,
      sectionLength,
    };
    if (section === "work") return <WorkEntryForm {...props} initial={initial as never} />;
    if (section === "education")
      return <EducationEntryForm {...props} initial={initial as never} />;
    if (section === "skills") {
      // Sibling population = the review's OTHER new skills entries (overrides
      // folded in) — the set this view actually holds. Collisions with the
      // stored profile stay the related unique-constraint issue's job.
      const siblingSkillKeys = review.news
        .filter((news) => news.section === "skills" && news.entryKey !== entryKey)
        .map((news) => {
          const sibling = draftEntryOf(news.entryKey, news.entry as Record<string, unknown>);
          return normalizeSkillTerm(typeof sibling.name === "string" ? sibling.name : "");
        });
      return (
        <SkillEntryForm {...props} initial={initial as never} siblingSkillKeys={siblingSkillKeys} />
      );
    }
    if (section === "languages") return <LanguageEntryForm {...props} initial={initial as never} />;
    if (section === "certificates") {
      // Sibling population = the review's OTHER new certificates entries
      // (overrides folded in) — the skills block's stance; collisions with
      // the stored profile stay a schema-contract question.
      const siblingCertificateKeys = review.news
        .filter((news) => news.section === "certificates" && news.entryKey !== entryKey)
        .map((news) => {
          const sibling = draftEntryOf(news.entryKey, news.entry as Record<string, unknown>);
          return normalizeSkillTerm(typeof sibling.name === "string" ? sibling.name : "");
        });
      return (
        <CertificateEntryForm
          {...props}
          initial={initial as never}
          siblingCertificateKeys={siblingCertificateKeys}
        />
      );
    }
    if (section === "awards") return <AwardEntryForm {...props} initial={initial as never} />;
    return <ExtraEntryForm {...props} section={section} initial={initial as never} />;
  };

  // Both realms share the same three-operation row, DOM, and testids.
  const opsRow = (args: {
    entryKey: string;
    onApply: () => void;
    onEdit: () => void;
    onDismiss: () => void;
  }) => <DraftActs busy={busy} pressed={pressedOn(args.entryKey)} {...args} />;

  /**
   * One basics draft row: single-value cards keep their plain paragraph, and
   * a card whose sources drafted DIFFERENT values offers every value as an
   * attributed choice — the apply then names the chosen HOLDER, and
   * the server re-reads the value from that source's stored draft.
   */
  const renderBasicsCard = (
    card: {
      entryKey: string;
      draftValue: string;
      sourceLabel: string;
      sourceIds: string[];
      values: ImportReviewBasicsValue[];
    },
    args: {
      testId: string;
      title: string;
      action: BasicsApplyAction;
      valueClassName: string;
      onEdit?: (draft: { value: string; sourceIds: string[] }) => void;
    },
  ) => {
    const side = basicsChoices[card.entryKey] ?? 0;
    const chosen = card.values[side] ?? card.values[0];
    const chosenValue = chosen?.value ?? card.draftValue;
    const multi = card.values.length > 1;
    return (
      <li className={DRAFT_CARD_CLASSES} data-testid={args.testId}>
        <div className="flex flex-wrap items-center gap-2">
          <Chip tier={1}>{ti("review.draftChip")}</Chip>
          <strong className="text-body">{args.title}</strong>
        </div>
        {multi ? (
          <DraftValueChoiceFieldset
            name={`basics-${card.entryKey}`}
            legend={args.title}
            options={card.values.map((value) => ({
              value: value.value,
              sourceLabel: value.sourceLabel,
            }))}
            side={side}
            onChange={(next) => setBasicsChoices((all) => ({ ...all, [card.entryKey]: next }))}
            testId={`${args.testId}-choices`}
          />
        ) : (
          <p className={args.valueClassName}>{card.draftValue}</p>
        )}
        <DraftSourceLine
          text={ti("review.source", {
            label: multi
              ? card.values.map((value) => value.sourceLabel).join(" / ")
              : card.sourceLabel,
          })}
        />
        <DraftActs
          busy={busy}
          pressed={pressedOn(card.entryKey)}
          entryKey={card.entryKey}
          onApply={() => {
            if (busy) return;
            press(`apply:${card.entryKey}`);
            applyPendingRef.current = true;
            apply.submit(
              {
                _action: args.action,
                expectedVersion: String(version),
                ...(multi && chosen !== undefined && { sourceId: chosen.sourceId }),
              },
              { method: "post", action: "/profile" },
            );
          }}
          {...(args.onEdit !== undefined && {
            onEdit: () => args.onEdit?.({ value: chosenValue, sourceIds: card.sourceIds }),
          })}
          onDismiss={() =>
            submitDismiss(
              `dismiss:${card.entryKey}`,
              card.sourceIds.map((sourceId) => ({ sourceId, entryKeys: [card.entryKey] })),
            )
          }
        />
      </li>
    );
  };

  // Apply sends no field values because the server recomputes them from stored drafts.
  // Dismiss every contributing source together so another source cannot restore the row.
  const renderBasicsDrafts = (
    name: ImportReviewNameDraft | null,
    label: ImportReviewLabelDraft | null,
    summary: ImportReviewSummaryDraft | null,
  ) => (
    <div {...sectionFrame("basics")}>
      <h3 id={sectionHeadingId("basics")} className="m-0 font-semibold text-fg text-title">
        {t("editor.section.basics")}
      </h3>
      {/* The entry sections' bulk row, mirrored (same present-means-shown
          rule, same labels) and — like theirs — right under the heading:
          apply targets only the fill-the-blank chain; dismiss consumes every
          basics draft × every holder — never news/conflicts. */}
      <div className="flex flex-wrap items-center gap-2">
        {basicsApplyChain.length > 0 ? (
          <Button
            variant="solid"
            size="sm"
            {...handFace("section-apply:basics")}
            onClick={() => submitApplyQueue("section-apply:basics", basicsApplyChain)}
            data-testid="import-section-apply-basics"
          >
            {ti("review.sectionApplyAll", { section: t("editor.section.basics") })}
          </Button>
        ) : null}
        {basicsDrafts.length > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            {...handFace("section-dismiss:basics")}
            onClick={dismissBasicsDrafts}
            data-testid="import-section-dismiss-basics"
          >
            {ti("review.sectionDismissAll", { section: t("editor.section.basics") })}
          </Button>
        ) : null}
      </div>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {name !== null
          ? renderBasicsCard(name, {
              testId: "import-name-draft",
              title: ti("review.nameTitle"),
              action: "apply-import-name",
              valueClassName: "m-0 text-sub",
              ...(onEditName !== undefined && { onEdit: onEditName }),
            })
          : null}
        {label !== null
          ? renderBasicsCard(label, {
              testId: "import-label-draft",
              title: ti("review.labelTitle"),
              action: "apply-import-label",
              valueClassName: "m-0 text-sub",
              ...(onEditLabel !== undefined && { onEdit: onEditLabel }),
            })
          : null}
        {summary !== null
          ? renderBasicsCard(summary, {
              testId: "import-summary-draft",
              title: ti("review.summaryTitle"),
              action: "apply-import-summary",
              valueClassName: "m-0 whitespace-pre-wrap text-sub",
              ...(onEditSummary !== undefined && { onEdit: onEditSummary }),
            })
          : null}
      </ul>
    </div>
  );

  /**
   * One drafted basics.profiles link: the normalized URL, every
   * holder's attribution, and two operations only — the links section stays
   * the sole URL editing surface, so link cards omit the edit action. Apply
   * names the card's sentinel key; the server re-derives the row from stored
   * drafts (reference-passing).
   */
  const renderLinkCard = (card: ImportReviewLinkDraft) => (
    <li key={card.entryKey} className={DRAFT_CARD_CLASSES} data-testid="import-link-draft">
      <div className="flex flex-wrap items-center gap-2">
        <Chip tier={1}>{ti("review.draftChip")}</Chip>
        <strong className="text-body">{ti("review.urlTitle")}</strong>
      </div>
      <p className="m-0 break-all text-sub">{card.draftValue}</p>
      <DraftSourceLine
        text={ti("review.source", {
          label:
            card.holders.length > 1
              ? card.holders.map((holder) => holder.sourceLabel).join(" / ")
              : card.sourceLabel,
        })}
      />
      <DraftActs
        busy={busy}
        pressed={pressedOn(card.entryKey)}
        entryKey={card.entryKey}
        onApply={() =>
          submitApplyQueue(`apply:${card.entryKey}`, [{ kind: "link", entryKey: card.entryKey }])
        }
        onDismiss={() =>
          submitDismiss(
            `dismiss:${card.entryKey}`,
            card.holders.map((holder) => ({
              sourceId: holder.sourceId,
              entryKeys: [holder.entryKey],
            })),
          )
        }
      />
    </li>
  );

  // The links section: the basics.url card (its testid, two
  // operations, and apply-import-url intent unchanged) plus every drafted
  // basics.profiles link, under the editor's own links heading — link
  // material never rides inside the basics block.
  const renderLinkDrafts = (url: ImportReviewUrlDraft | null) => (
    <div {...sectionFrame("links")}>
      <h3 id={sectionHeadingId("links")} className="m-0 font-semibold text-fg text-title">
        {t("editor.section.links")}
      </h3>
      <div className="flex flex-wrap items-center gap-2">
        {linksApplyChain.length > 0 ? (
          <Button
            variant="solid"
            size="sm"
            {...handFace("section-apply:links")}
            onClick={() => submitApplyQueue("section-apply:links", linksApplyChain)}
            data-testid="import-section-apply-links"
          >
            {ti("review.sectionApplyAll", { section: t("editor.section.links") })}
          </Button>
        ) : null}
        {linkDraftCount > 0 ? (
          <Button
            variant="ghost"
            size="sm"
            {...handFace("section-dismiss:links")}
            onClick={dismissLinkDrafts}
            data-testid="import-section-dismiss-links"
          >
            {ti("review.sectionDismissAll", { section: t("editor.section.links") })}
          </Button>
        ) : null}
      </div>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {/* Two operations only on the url card: the links section stays the
            sole URL editing surface, so it omits the edit action. */}
        {url !== null
          ? renderBasicsCard(url, {
              testId: "import-url-draft",
              title: ti("review.urlTitle"),
              action: "apply-import-url",
              valueClassName: "m-0 break-all text-sub",
            })
          : null}
        {review.links.map(renderLinkCard)}
      </ul>
    </div>
  );

  // The unclassified section: drafted basics fields with no
  // deterministic write path. Explicit — the value is shown, counted, and
  // dismissible for every holder at once — and dismiss-only, because no
  // apply target exists; the note says so instead of a disabled control.
  const renderUnclassifiedDrafts = () => (
    <div {...sectionFrame("unclassified")}>
      <h3 id={sectionHeadingId("unclassified")} className="m-0 font-semibold text-fg text-title">
        {ti("review.unclassifiedHeading")}
      </h3>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          variant="ghost"
          size="sm"
          {...handFace("section-dismiss:unclassified")}
          onClick={dismissUnclassifiedDrafts}
          data-testid="import-section-dismiss-unclassified"
        >
          {ti("review.sectionDismissAll", { section: ti("review.unclassifiedHeading") })}
        </Button>
      </div>
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {review.unclassified.map((card) => (
          <li
            key={card.entryKey}
            className={DRAFT_CARD_CLASSES}
            data-testid="import-unclassified-draft"
          >
            <div className="flex flex-wrap items-center gap-2">
              <Chip tier={1}>{ti("review.draftChip")}</Chip>
              <strong className="text-body">
                {ti(`review.unclassifiedField.${card.field}`, { defaultValue: card.field })}
              </strong>
            </div>
            <p className="m-0 text-sub">{card.values.join(" · ")}</p>
            <p className="m-0 text-fg-muted text-meta">{ti("review.unclassifiedNote")}</p>
            <DraftSourceLine
              text={ti("review.source", {
                label:
                  card.holders.length > 1
                    ? card.holders.map((holder) => holder.sourceLabel).join(" / ")
                    : card.sourceLabel,
              })}
            />
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="ghost"
                size="sm"
                {...handFace(`dismiss:${card.entryKey}`)}
                onClick={() =>
                  submitDismiss(
                    `dismiss:${card.entryKey}`,
                    card.holders.map((holder) => ({
                      sourceId: holder.sourceId,
                      entryKeys: [holder.entryKey],
                    })),
                  )
                }
                data-testid={`import-dismiss-${card.entryKey}`}
              >
                {ti("review.dismiss")}
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );

  /** The kind:"new" item with any non-default variant choices as picks. */
  const newsItem = (news: ImportReviewNewEntry): ImportApplyItem => {
    const picks: ImportFieldPick[] = [];
    for (const variant of news.variantFields) {
      const side = variantChoices[news.entryKey]?.[variant.field] ?? 0;
      if (side === 0) continue;
      const option = variant.options[side];
      if (option === undefined) continue;
      picks.push({ field: variant.field, sourceId: option.sourceId, entryKey: option.entryKey });
    }
    return {
      kind: "new",
      sourceId: news.sourceId,
      entryKey: news.entryKey,
      ...(picks.length > 0 && { picks }),
    };
  };

  /** A chosen option's client-side value — structured proficiency rebuilt from its level. */
  const optionEntryValue = (field: string, value: string): unknown =>
    field === "proficiency" ? { scale: "mw7", level: Number(value) } : value;

  const renderNews = (news: ImportReviewNewEntry) => {
    let entry = draftEntryOf(news.entryKey, news.entry as Record<string, unknown>);
    // Fold non-default variant choices in, so the card text, the edit form
    // and the rewrite-override apply all show the value the reviewer picked.
    for (const variant of news.variantFields) {
      const side = variantChoices[news.entryKey]?.[variant.field] ?? 0;
      const option = variant.options[side];
      if (side === 0 || option === undefined) continue;
      entry = { ...entry, [variant.field]: optionEntryValue(variant.field, option.value) };
    }
    const sectionEntries = (profile[news.section] ?? []) as readonly unknown[];
    const summary =
      news.section === "work" && typeof entry.summary === "string" ? entry.summary : null;
    const meta = entryMeta(entry, t("profile:editor.period.rangeSeparator"));
    const alignment = news.section === "skills" ? skillAlignments[news.entryKey] : undefined;
    return (
      <li key={news.entryKey} className={DRAFT_CARD_CLASSES} data-testid="import-draft-entry">
        <div className="flex flex-wrap items-center gap-2">
          <Chip tier={1}>{ti("review.draftChip")}</Chip>
          <strong
            className="wrap-anywhere text-body outline-none"
            tabIndex={-1}
            data-testid="import-draft-entry-title"
          >
            {cardTitle(news.section, entry)}
          </strong>
          {meta !== "" ? <span className="text-fg-muted text-sub">{meta}</span> : null}
        </div>
        {summary !== null ? <p className="m-0 whitespace-pre-wrap text-sub">{summary}</p> : null}
        {summaryOverrides[news.entryKey] !== undefined ? (
          <p className="m-0 text-fg-muted text-meta" data-testid="import-rewrite-note">
            {t("import.review.rewriteApplied")}
          </p>
        ) : null}
        <DraftSourceLine
          text={ti("review.source", {
            label:
              news.holders.length > 1
                ? news.holders.map((holder) => holder.sourceLabel).join(" / ")
                : news.sourceLabel,
          })}
        />
        {/* Where holders disagree, every distinct value is a choice with its
            own attribution — the canonical first is the default. */}
        {news.variantFields.map((variant) => {
          const name = `news-${news.entryKey}-${variant.field}`;
          return (
            <DraftValueChoiceFieldset
              key={variant.field}
              name={name}
              legend={t(
                FIELD_LABEL_KEYS[news.section][variant.field] ?? "import.review.fieldFallback",
                {
                  field: variant.field,
                },
              )}
              options={variant.options.map((option) => ({
                value: optionDisplay(news.section, variant.field, option.value),
                sourceLabel: option.sourceLabel,
              }))}
              side={variantChoices[news.entryKey]?.[variant.field] ?? 0}
              onChange={(next) =>
                setVariantChoices((all) => ({
                  ...all,
                  [news.entryKey]: { ...all[news.entryKey], [variant.field]: next },
                }))
              }
              testId={`import-variant-field-${variant.field}`}
            />
          );
        })}
        {/* Community-spelling suggestion — neutral tone: the
            decisive action stays the existing apply button, and the default
            (untouched) path applies the verbatim spelling. */}
        {alignment !== undefined ? (
          <div className="flex flex-wrap items-center gap-2" data-testid="import-skill-align">
            {nameOverrides[news.entryKey] === undefined ? (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={(event) => {
                  spellingAnswer.pressed(event.currentTarget);
                  setNameOverrides((current) => ({ ...current, [news.entryKey]: alignment }));
                }}
                data-testid={`import-skill-align-${news.entryKey}`}
              >
                {ti("review.alignSuggest", { display: alignment })}
              </Button>
            ) : (
              <>
                <p
                  ref={spellingAnswer.sentence}
                  tabIndex={-1}
                  className="m-0 text-fg-muted text-meta outline-none"
                  data-testid="import-skill-align-note"
                >
                  {ti("review.alignNote", { display: alignment })}
                </p>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={(event) => {
                    spellingTakenBack(event.currentTarget);
                    setNameOverrides((current) => {
                      const { [news.entryKey]: _removed, ...rest } = current;
                      return rest;
                    });
                  }}
                  data-testid={`import-skill-align-revert-${news.entryKey}`}
                >
                  {ti("review.alignRevert")}
                </Button>
              </>
            )}
          </div>
        ) : null}
        {news.section === "work" && summary !== null && summary !== "" ? (
          <DraftInstructedRewrite
            entryKey={news.entryKey}
            value={summary}
            onReplace={(next) =>
              setSummaryOverrides((current) => ({ ...current, [news.entryKey]: next }))
            }
          />
        ) : null}
        {editingKey === news.entryKey
          ? renderEditForm(
              news.section,
              news.entryKey,
              news.sourceId,
              entry,
              sectionEntries.length,
              null,
              sectionEntries.length,
            )
          : opsRow({
              entryKey: news.entryKey,
              onApply: () =>
                summaryOverrides[news.entryKey] === undefined &&
                nameOverrides[news.entryKey] === undefined
                  ? submitApply(`apply:${news.entryKey}`, [newsItem(news)])
                  : submitDirectUpsert({
                      section: news.section,
                      index: sectionEntries.length,
                      entry,
                      sourceId: news.sourceId,
                      entryKey: news.entryKey,
                    }),
              onEdit: () => setEditingKey(news.entryKey),
              onDismiss: () =>
                submitDismiss(
                  `dismiss:${news.entryKey}`,
                  news.holders.map((holder) => ({
                    sourceId: holder.sourceId,
                    entryKeys: [holder.entryKey],
                  })),
                ),
            })}
      </li>
    );
  };

  const renderConflict = (conflict: ImportReviewConflict) => {
    const currentEntries = (profile[conflict.section] ?? []) as ReadonlyArray<
      Record<string, unknown>
    >;
    const current = currentEntries[conflict.index] ?? {};
    // Derive current-value attribution from claim provenance and present it with
    // the same vocabulary as imported attribution.
    const provenanceLabels: Record<string, string> = {
      provided: ti("review.provenance.provided"),
      observed: ti("review.provenance.observed"),
      inferred: ti("review.provenance.inferred"),
    };
    const currentSourceLabel = ti("review.currentSource", {
      label:
        provenanceLabels[typeof current.provenance === "string" ? current.provenance : ""] ??
        provenanceLabels.provided,
    });
    const draft = draftEntryOf(conflict.entryKey, conflict.entry as Record<string, unknown>);
    const chosen = conflictChoices[conflict.entryKey] ?? {};
    const labelKeys = FIELD_LABEL_KEYS[conflict.section];
    // Prefill from the current entry, then overlay fields chosen from the drafts.
    const prefill: Record<string, unknown> = { ...current };
    for (const field of conflict.fields) {
      const side = chosen[field.field] ?? "current";
      if (side === "current") continue;
      const option = field.options[side];
      if (option === undefined) continue;
      prefill[field.field] = optionEntryValue(field.field, option.value);
    }
    return (
      <li
        key={conflict.entryKey}
        className={DRAFT_CARD_CLASSES}
        data-testid="import-conflict-entry"
      >
        <div className="flex flex-wrap items-center gap-2">
          <Chip tier={1}>{ti("review.draftChip")}</Chip>
          <strong className="wrap-anywhere text-body" data-testid="import-conflict-entry-title">
            {cardTitle(conflict.section, draft)}
          </strong>
        </div>
        <p className="m-0 text-fg-muted text-sub">{t("import.review.conflictHead")}</p>
        {conflict.fields.map((field) => {
          const side = chosen[field.field] ?? "current";
          const setSide = (next: "current" | number) =>
            setConflictChoices((all) => ({
              ...all,
              [conflict.entryKey]: { ...all[conflict.entryKey], [field.field]: next },
            }));
          const name = `conflict-${conflict.entryKey}-${field.field}`;
          return (
            <ConflictChoiceFieldset
              key={field.field}
              name={name}
              legend={t(labelKeys[field.field] ?? "import.review.fieldFallback", {
                field: field.field,
              })}
              currentValue={
                field.currentValue === undefined
                  ? undefined
                  : optionDisplay(conflict.section, field.field, field.currentValue)
              }
              currentSourceLabel={currentSourceLabel}
              options={field.options.map((option) => ({
                value: optionDisplay(conflict.section, field.field, option.value),
                sourceLabel: option.sourceLabel,
              }))}
              side={side}
              onChange={setSide}
              testId={`import-conflict-field-${field.field}`}
            />
          );
        })}
        {editingKey === conflict.entryKey
          ? renderEditForm(
              conflict.section,
              conflict.entryKey,
              conflict.sourceId,
              prefill,
              conflict.index,
              currentEntries[conflict.index] ?? null,
              currentEntries.length,
            )
          : opsRow({
              entryKey: conflict.entryKey,
              onApply: () => submitApply(`apply:${conflict.entryKey}`, [conflictItem(conflict)]),
              onEdit: () => setEditingKey(conflict.entryKey),
              onDismiss: () =>
                submitDismiss(
                  `dismiss:${conflict.entryKey}`,
                  conflict.holders.map((holder) => ({
                    sourceId: holder.sourceId,
                    entryKeys: [holder.entryKey],
                  })),
                ),
            })}
      </li>
    );
  };

  return (
    <section
      ref={reviewRef}
      className={`${FRAME_CLASSES} gap-3`}
      data-testid="import-review"
      aria-label={ti("review.panelTitle")}
      {...LIST_FRAME_PROPS}
    >
      <Banner variant="success" data-testid="import-review-banner" role="status">
        {t("import.review.banner", {
          drafts: String(reviewCounts.drafts),
          conflictsPart:
            reviewCounts.conflicts > 0
              ? t("import.review.bannerConflicts", {
                  conflicts: String(reviewCounts.conflicts),
                })
              : "",
        })}
      </Banner>
      {review.news.length +
        review.conflicts.length +
        basicsDrafts.length +
        linkDraftCount +
        review.unclassified.length >
      0 ? (
        <div className="flex flex-wrap items-center gap-2">
          {hasBulkApplyDrafts(review, basicsApplyChain, linksApplyChain) ? (
            <Button
              variant="solid"
              size="sm"
              {...handFace("apply-all")}
              onClick={applyAllDrafts}
              data-testid="import-review-apply-all"
            >
              {ti("review.applyAll")}
            </Button>
          ) : null}
          <Button
            variant="ghost"
            size="sm"
            {...handFace("dismiss-all")}
            onClick={dismissAllDrafts}
            data-testid="import-review-dismiss-all"
          >
            {ti("review.dismissAll")}
          </Button>
        </div>
      ) : null}
      {failure !== null ? (
        <Banner variant="error" data-testid="import-review-error">
          {/* Applying basics resends any stored name. A refusal here cannot be resolved by directing the candidate to the name field. */}
          {"error" in failure
            ? failure.error
            : failure.fieldErrors.map((fieldError) => fieldError.message).join(" / ")}
        </Banner>
      ) : null}
      {review.name !== null || review.label !== null || review.summary !== null
        ? renderBasicsDrafts(review.name, review.label, review.summary)
        : null}
      {linkDraftCount > 0 ? renderLinkDrafts(review.url) : null}
      {ENTRY_SECTIONS_ORDER.map((section) => {
        const news = review.news.filter((entry) => entry.section === section);
        const conflicts = review.conflicts.filter((entry) => entry.section === section);
        if (news.length === 0 && conflicts.length === 0) return null;
        const dismissAll = () => {
          const bySource = new Map<string, string[]>();
          for (const item of [...news, ...conflicts]) {
            for (const holder of item.holders) {
              addDismissKey(bySource, holder.sourceId, holder.entryKey);
            }
          }
          submitDismiss(
            `section-dismiss:${section}`,
            Array.from(bySource, ([sourceId, entryKeys]) => ({ sourceId, entryKeys })),
          );
        };
        return (
          <div key={section} {...sectionFrame(section)}>
            <h3 id={sectionHeadingId(section)} className="m-0 font-semibold text-fg text-title">
              {t(`editor.section.${section}`)}
            </h3>
            {/* Right under the heading so long sections announce their bulk
                operations before the cards start; labels carry the section
                name to disambiguate from the page-top whole-review row. Shown
                whenever a target exists — a single draft gets the same
                section operations as many. */}
            <div className="flex flex-wrap items-center gap-2">
              {news.length > 0 ? (
                <Button
                  variant="solid"
                  size="sm"
                  {...handFace(`section-apply:${section}`)}
                  onClick={() => submitApply(`section-apply:${section}`, news.map(newsItem))}
                  data-testid={`import-section-apply-${section}`}
                >
                  {ti("review.sectionApplyAll", { section: t(`editor.section.${section}`) })}
                </Button>
              ) : null}
              {news.length + conflicts.length > 0 ? (
                <Button
                  variant="ghost"
                  size="sm"
                  {...handFace(`section-dismiss:${section}`)}
                  onClick={dismissAll}
                  data-testid={`import-section-dismiss-${section}`}
                >
                  {ti("review.sectionDismissAll", { section: t(`editor.section.${section}`) })}
                </Button>
              ) : null}
            </div>
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {news.map(renderNews)}
              {conflicts.map(renderConflict)}
            </ul>
          </div>
        );
      })}
      {review.unclassified.length > 0 ? renderUnclassifiedDrafts() : null}
    </section>
  );
}
