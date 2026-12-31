import {
  normalizeOccupationQuery,
  type OccupationRefNamed,
  occupationSearchResultSchema,
} from "@matchwire/schema";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import type { TransportFailed } from "../../lib/transport-failure";
import { useSendQueue } from "../../lib/use-send-queue";
import type { CreateOccupationResponse } from "../../routes/api-occupations";
import { useAnswerInPlace } from "./answer-in-place-focus";
import { Chip } from "./chip";
import { CHIP_SEAT_CLASS, CHIP_SEAT_PROPS } from "./chip-remove-focus";
import { cn, FOCUS_RING } from "./cn";
import { TermCombobox, type TermComboboxHit } from "./term-combobox";

/**
 * Shared occupation combobox over `TermCombobox`. Typing returns the
 * meaning-based search's hits (`/api/occupations`, the `{ mode, hits }` wire
 * shape parsed with `occupationSearchResultSchema` — a payload that is not
 * that shape reads as no rows); a hit is the row's number and the viewer's-
 * language display name, nearest in meaning first with an exact display-name
 * match pinned to the top, and no sub-line says why a row matched. Picking
 * one hands the occupation's number and name to the save as `{ id, name }`
 * (ADR-0237 — one reference shape, one chip kind); the save keeps the number
 * alone, and a read fills the name back in the viewer's language. A word the
 * vocabulary does not know becomes a row the moment it is added:
 * once the search has SETTLED without an exact hit, the list opens with an
 * "add as typed" row (`createPosition="leading"` — the typed word is itself
 * an occupation the moment it is added, so it is the top-most hand); the walk
 * still starts on the first hit, and ↑ reaches the row. Activating it POSTs
 * the word (a form field) to `/api/occupations`, whose action creates (or
 * folds onto) the row and answers with its number, and the answer lands as an
 * ordinary `{ id, name }` chip. Enter before the search settles does nothing
 * — no selection, no row (`createAfterSettle`). A word added while another's
 * answer is awaited is not dropped: the field empties as always, the word
 * waits its turn and goes out after it, and the answers land as chips in the
 * order the words were added (a word whose key is already out or waiting
 * would be the same chip, so it is not sent twice).
 * A refused answer (400) adds no chip and says nothing: the person does not
 * see the failure and may simply type the word again. A send cut off before
 * the server's verdict adds no chip here either — the route's `clientAction`
 * answers `{ transportFailed: true }` into the face (D-248) and the host
 * page's own `SendFailedBanner` says it as another hand (`useSendFailed`);
 * the combobox itself stays silent, and typing the word again is the retry.
 *
 * - Controlled through `value` and `onChange`; the candidate and job-posting
 *   consumers store the selection as-is.
 * - `maxSelected` is an engineering cap, not a user-facing concept. Reaching
 *   it disables input without announcing a numeric maximum. A word out or
 *   waiting counts toward it with the chips.
 * - Search calls `/api/occupations` after 300ms and never affects ranking
 *   (ADR-0072/0104).
 * - Search is the only entry point: an empty input opens nothing. With no
 *   selection the chip position reads no occupation restriction (`empty`), and that
 *   one line is the sole empty-state guidance on every face — no help text
 *   restates it below the chips.
 * - An optional row of `suggestions` (the job-posting consumer's
 *   title-derived candidates) sits between the chips and the input as
 *   pressable quiet chips; pressing one is the same `add` as a typeahead pick.
 *   Without the prop the row does not exist — the candidate consumer renders
 *   byte-identically. A pressed suggestion leaves the row as it is picked
 *   (the whole row at the cap), so the focus it held goes to the chip the
 *   press made (`answer-in-place-focus.ts`): the chip's seat is no control —
 *   `tabIndex={-1}`, no ring — and the next Tab is that chip's remove hand.
 * - Every chip's row is that same seat (`CHIP_SEAT_PROPS`): a chip removed by
 *   its × hands the focus the × held to the chip beside it, and the last one
 *   to the search field (`chip-remove-focus.ts`).
 */

/**
 * The pressable suggestion chip — the `RefChip` face on the quiet skin: a
 * soft-bordered pill, wire on hover, the shared focus ring, and a label that
 * says what pressing adds.
 */
const SUGGESTION_CHIP_CLASSES = cn(
  "coarse-hit-target inline-flex max-w-full cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-full border border-border-soft bg-transparent px-2.5 py-px font-sans text-fg text-meta transition hover:border-wire hover:bg-wire-tint motion-reduce:transition-none",
  FOCUS_RING,
);

/**
 * Item shape shared across candidate and job-posting consumers: the displayed
 * shape of one occupation reference — the number and the name the chip
 * shows (the loader's viewer's-language fill, or a hit's label). Both
 * consumers send it as is; the save choke keeps the number alone.
 */
export type OccupationSelection = OccupationRefNamed;

export interface OccupationComboboxProps {
  /** Selected occupations in insertion order. */
  value: readonly OccupationSelection[];
  onChange: (next: OccupationSelection[]) => void;
  /**
   * Engineering cap on selections. Reaching it only disables input; this
   * component does not expose limit copy.
   */
  maxSelected?: number;
  /**
   * Optional one-line explanation rendered below input only at the cap. Without
   * it, disabling is silent. The consumer owns localized copy, which must avoid
   * numbers and words such as "limit" or "maximum".
   */
  ceilingNote?: string;
  /**
   * Candidates offered before any typing (the job-posting consumer's
   * title-derived references, `{ id, name }`). Already-selected numbers are
   * dropped; the row is absent when nothing remains or the cap is reached.
   * Pressing one adds it exactly like a typeahead pick — nothing else is
   * recorded.
   */
  suggestions?: readonly OccupationSelection[];
  /** The row's one-line heading; the consumer owns localized copy. */
  suggestionsLabel?: string;
  id?: string;
  "data-testid"?: string;
}

export function OccupationCombobox({
  value,
  onChange,
  maxSelected,
  ceilingNote,
  suggestions,
  suggestionsLabel,
  id,
  "data-testid": testId,
}: OccupationComboboxProps) {
  const { t } = useTranslation("occupations");
  const ceilingNoteId = useId();
  const createFetcher = useFetcher<
    CreateOccupationResponse | { error: string } | TransportFailed
  >();
  // "Add as typed": one POST at a time, the words added meanwhile behind it.
  // The answer lands as a chip exactly once. A refusal or a cut-off send (no
  // `id`) adds nothing and shows nothing here — the input is already empty,
  // so the person simply types again if they want to; the cut-off send is
  // the host page's Banner's to say. Either way the next word goes out: the
  // words do not depend on each other, and a dropped one would vanish unsaid.
  const creates = useSendQueue(
    createFetcher,
    (text: string) =>
      // A form body (the default encoding): the root content-type gate admits
      // forms, and one typed word is one field.
      createFetcher.submit({ text }, { method: "post", action: "/api/occupations" }),
    (_text, answer) => {
      const isChipAnswer =
        "id" in answer && typeof answer.id === "string" && typeof answer.name === "string";
      if (isChipAnswer) land({ id: answer.id, name: answer.name });
      return "next";
    },
  );

  // The suggestion last pressed: its chip takes the focus the press held.
  const [pressedSuggestion, setPressedSuggestion] = useState<string | null>(null);
  const landing = useAnswerInPlace();
  // The field a list emptied by a chip's × hands its focus to.
  const searchField = useRef<HTMLInputElement>(null);

  // Identity is the number — the schema's duplicate-rejection axis.
  const selectedIds = new Set(value.map((occupation) => occupation.id));
  const atCeiling =
    maxSelected !== undefined && value.length + creates.waiting.length >= maxSelected;
  const showCeilingNote = atCeiling && ceilingNote !== undefined;
  // Suggestions the consumer offered minus what is already selected; the row
  // exists only while something is left to press and the cap allows it.
  const shownSuggestions = atCeiling
    ? []
    : (suggestions ?? []).filter((suggestion) => !selectedIds.has(suggestion.id));

  function add(occupation: OccupationSelection) {
    // Input normally prevents additions at the cap. Keep this guard for an
    // externally updated value while the listbox is open. Ignore a number
    // already selected silently.
    if (!atCeiling && !selectedIds.has(occupation.id)) {
      // Confirmation already means save, so this component emits no event.
      onChange([...value, occupation]);
    }
  }

  function parseHits(data: unknown): TermComboboxHit[] {
    // The wire shape is the schema's; anything else is "no rows" (the same
    // quiet outcome a zero-hit search has), never a thrown parse.
    const parsed = occupationSearchResultSchema.safeParse(data);
    if (!parsed.success) return [];
    // `mode` is not shown: `exact_only` still lists the exact rows, and the
    // create row follows the same gate as always.
    return parsed.data.hits
      .filter((hit) => !selectedIds.has(hit.id))
      .map((hit) => ({
        id: hit.id,
        label: hit.name,
        matchTexts: [hit.name],
        exact: hit.exact,
      }));
  }

  /** A created word's answer: its place was held by the word while it was out. */
  function land(occupation: OccupationSelection) {
    const roomLeft = maxSelected === undefined || value.length < maxSelected;
    if (roomLeft && !selectedIds.has(occupation.id)) onChange([...value, occupation]);
  }

  function pick(hit: TermComboboxHit) {
    add({ id: hit.id, name: hit.label });
  }

  /**
   * The create row's activation: POST the typed word once, after the words
   * already out or waiting. A word whose key is among them is not sent again
   * — the choke folds a same-key word onto the same row, so its answer is
   * the same chip.
   */
  function create(text: string) {
    const key = normalizeOccupationQuery(text);
    if (creates.waiting.some((word) => normalizeOccupationQuery(word) === key)) return;
    creates.press(text);
  }

  /** A same-key word is already a chip: the create row would only make a duplicate the `add` guard drops. */
  function canCreate(text: string): boolean {
    const key = normalizeOccupationQuery(text);
    return !value.some((occupation) => normalizeOccupationQuery(occupation.name) === key);
  }

  return (
    <div data-testid={testId}>
      <ul aria-label={t("chipsLabel")} className="m-0 flex list-none flex-wrap gap-1.5 p-0">
        {value.length === 0 ? (
          <li className="text-fg-muted text-meta">{t("empty")}</li>
        ) : (
          value.map((occupation, index) => (
            <li
              key={occupation.id}
              {...CHIP_SEAT_PROPS}
              className={cn("list-none", CHIP_SEAT_CLASS)}
              ref={occupation.id === pressedSuggestion ? landing.sentence : undefined}
              data-testid={testId === undefined ? undefined : `${testId}-chip-${index}`}
            >
              <Chip
                tier={1}
                onRemove={() => {
                  // A chip picked again later is an ordinary chip, not the press's landing.
                  if (occupation.id === pressedSuggestion) setPressedSuggestion(null);
                  onChange(value.filter((entry) => entry.id !== occupation.id));
                }}
                removeLabel={t("remove", { label: occupation.name })}
                addField={searchField}
              >
                {occupation.name}
              </Chip>
            </li>
          ))
        )}
      </ul>
      {shownSuggestions.length > 0 ? (
        <div
          data-testid={testId === undefined ? undefined : `${testId}-suggestions`}
          className="mb-2 flex flex-wrap items-center gap-1.5"
        >
          {suggestionsLabel === undefined ? null : (
            <span className="text-fg-muted text-meta">{suggestionsLabel}</span>
          )}
          {shownSuggestions.map((suggestion, index) => (
            <button
              key={suggestion.id}
              type="button"
              aria-label={t("acceptSuggestion", { label: suggestion.name })}
              data-testid={testId === undefined ? undefined : `${testId}-suggestion-${index}`}
              className={SUGGESTION_CHIP_CLASSES}
              onClick={(event) => {
                landing.pressed(event.currentTarget);
                setPressedSuggestion(suggestion.id);
                add(suggestion);
              }}
            >
              <span aria-hidden="true">＋</span>
              <span className="truncate">{suggestion.name}</span>
            </button>
          ))}
        </div>
      ) : null}
      <TermCombobox
        mode="multi"
        searchPath="/api/occupations"
        parseHits={parseHits}
        normalizeTerm={normalizeOccupationQuery}
        onPick={pick}
        createLabel={(text) => t("addVerbatim", { text })}
        createPosition="leading"
        createAfterSettle
        canCreate={canCreate}
        onCreate={create}
        // A settled zero-row set (a same-key word already selected) shows
        // this instead of a silent unmount — one generic wording.
        emptyNote={t("noMatches")}
        disabled={atCeiling}
        placeholder={t("placeholder")}
        ariaLabel={t("searchLabel")}
        id={id}
        inputRef={searchField}
        aria-describedby={showCeilingNote ? ceilingNoteId : undefined}
        // The chips-to-input gap is the component's own (`mt-1.5`, the same
        // spelling as the skills picker), so every face spaces the field alike.
        className="mt-1.5 max-w-md"
        data-testid={testId}
      />
      {showCeilingNote ? (
        <p
          id={ceilingNoteId}
          data-testid={testId === undefined ? undefined : `${testId}-ceiling-note`}
          className="mt-1 mb-0 text-fg-muted text-meta"
        >
          {ceilingNote}
        </p>
      ) : null}
    </div>
  );
}
