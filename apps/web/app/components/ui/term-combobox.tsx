import {
  type ChangeEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type Ref,
  useEffect,
  useId,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { useFetcher } from "react-router";
import { SUGGESTION_QUERY_MAX_LENGTH } from "../../lib/suggestion-query";
import { useHeardReadFailure } from "../../lib/timed-read-failure";
import { isReadFailed } from "../../lib/transport-failure";
import { isImeCommitEnter } from "../search/ime-guard";
import { cn } from "./cn";
import { ComboboxInput } from "./combobox-input";
import { USES_ESCAPE_MARK } from "./overlay-escape";

/**
 * Shared searchable term combobox: a resource-route-backed typeahead with a
 * consumer-supplied "create as typed" row. One component serves both selection
 * shapes — `multi` (picks append chips the consumer renders; the input clears
 * after each pick) and `single` (the input IS the controlled value; a pick just
 * settles its text). ARIA comes from `ComboboxInput` (the primitive owns the
 * wiring); this component owns the listbox, the ↑↓/Enter walk, the IME
 * commit-Enter guard, the 300ms debounced `useFetcher` search with stale-result
 * suppression, and the create-row gate. Enter never reaches a wrapping form:
 * submits stay on the consumer's explicit buttons.
 *
 * The create row appears only while the trimmed input's normalized key matches
 * NO shown hit's match texts (an exact hit makes list selection the honest
 * path); consumers gate it further via `canCreate` and word it via
 * `createLabel`. Where the row sits
 * is the consumer's choice (`createPosition`): after the hits by default, or
 * before them for a consumer whose typed word is itself a first-class answer.
 * Either way, once something is typed the walk RESTS on the first hit — a
 * leading create row is one ↑ away, never what a bare Enter picks while hits
 * exist.
 *
 * Before anything is typed the walk rests on NO row: while the input is empty
 * (the idle rows), and while the list the field's focus opened over a single
 * field's value has not been typed into since (its create row included). Text
 * a multi field kept from before its blur is typed text and rests as such.
 * The answer is not among those rows yet — it is still to be typed, or it is
 * the value already in the field — and a row told as selected is what a
 * screen reader reads in place of the field's own name. ↓ reaches the first
 * row, ↑ from it returns to no row, and a bare Enter with no row selected
 * picks nothing and leaves the list open.
 *
 * A consumer whose typed text is itself the answer and whose rows only save
 * retyping (a name) says `restOn="input"`: the walk then rests on NO row. The
 * list opens with nothing selected and nothing told as selected, ↓ reaches the
 * first row, ↑ from the first row returns to the typed text, and an Enter with
 * no row selected keeps the typed text and closes the list.
 *
 * A search that never reached the route's answer (the line dropped, a 5xx)
 * arrives as the route's `ReadFailed` answer and changes nothing the person
 * typed: the input, its focus and the picked chips stay, and the list says so
 * in one quiet line where a settled-empty list says "no match" — the one
 * sentence this component words itself (`common:error.readFailed`); every
 * other word is the consumer's. The rows are those of a search still in
 * flight: no hits, and the create row only for a consumer that offers it
 * without waiting (a failed search cannot say there was no match). Typing
 * again is the retry.
 *
 * A text longer than the suggestion routes search (`SUGGESTION_QUERY_MAX_LENGTH`)
 * is never sent: the route would refuse it with a 400, the server's settled
 * answer, and that lands on the page's boundary and takes the page and what
 * was typed with it. Nothing is asked, so the list settles at once as a
 * search with no hits does — the create row where the consumer offers
 * one, else its empty note — and the field is not cut short, so a name too
 * long to add is still the write's own refusal to say.
 */

export interface TermComboboxHit {
  /** Stable row identity within one result set (a canonical URI, a display string). */
  id: string;
  /** Primary row text; a pick in single mode settles this into the input. */
  label: string;
  /** Quiet right-aligned attribution (e.g. which synonym matched). */
  sublabel?: string;
  /** Texts whose normalized form counts as covering the typed input (label + matched synonym). */
  matchTexts: readonly string[];
  /**
   * The route already judged this row an exact match for the typed input
   * (the occupation search's display-name fold across every language): the
   * row covers the input even when its shown `label` is in another language
   * than what was typed, so the create row stays away. Omitted = judged by
   * `matchTexts` alone.
   */
  exact?: boolean;
  /**
   * Picking this row navigates within the open list (a browse category)
   * instead of completing: the list stays open, the walk resets to the top,
   * and the input is left alone.
   */
  keepOpen?: boolean;
}

export interface TermComboboxProps {
  /** `multi`: picks clear the input and keep focus. `single`: the input is the value. */
  mode: "multi" | "single";
  /** single mode: the controlled input text (the field's value itself). */
  value?: string;
  /** single mode: fired on every input edit (picks fire `onPick` instead). */
  onValueChange?: (next: string) => void;
  /** Resource route queried as `<searchPath>?q=<input>`; omit with `searchRows`. */
  searchPath?: string;
  /** Maps (and filters) the route's payload into rows; runs only on settled responses. */
  parseHits?: (data: unknown) => TermComboboxHit[];
  /**
   * Client-side row source over a small static vocabulary (no resource
   * route, no debounce — every keystroke settles synchronously). Mutually
   * exclusive with `searchPath`/`parseHits`; supply exactly one source.
   */
  searchRows?: (query: string) => TermComboboxHit[];
  /** Client mirror of the route's normalization — used ONLY for the create-row gate. */
  normalizeTerm: (raw: string) => string;
  onPick: (hit: TermComboboxHit) => void;
  /** Create-row copy for the trimmed input; omitted = no create row (single-value fields). */
  createLabel?: (text: string) => string;
  /** Quiet right-aligned note on the create row. */
  createSublabel?: string;
  /** Extra consumer gate on the create row (e.g. suppress own duplicates). */
  canCreate?: (text: string) => boolean;
  onCreate?: (text: string) => void;
  /**
   * Where the create row sits among the hits: `trailing` (default) puts it
   * after them, `leading` before them. Once something is typed the walk's
   * resting row is the first hit in both cases; with `leading` the create row
   * is reached by ↑.
   */
  createPosition?: "leading" | "trailing";
  /**
   * Offer the create row only once the search has SETTLED for the typed
   * text: a consumer whose create writes a row of record must not
   * let Enter under the debounce or in flight create what the next result
   * set would have offered as a hit. Default false — a client-side create
   * (a skill, a company name) has no reason to wait.
   */
  createAfterSettle?: boolean;
  /**
   * Where the walk rests before any ↑↓ once something is typed: `firstHit`
   * (default) — the first hit is selected and a bare Enter picks it; `input` —
   * no row is selected until ↓, and a bare Enter keeps the typed text and
   * closes the list. Before anything is typed both rest on no row (the
   * component's docblock). `input` is for a field whose typed text is the value and whose rows
   * are suggestions only; it is opted into, never derived from the other props.
   */
  restOn?: "firstHit" | "input";
  /**
   * Bulk fast path (multi mode): called on every non-composing input change.
   * Return the names to add as ONE batch (a delimiter was typed or a
   * delimited list was pasted) — the input clears and `onBulkAdd` fires — or
   * `null` to keep typing. Runs again on `compositionend` so an IME-committed
   * delimiter still splits.
   */
  splitBulkText?: (raw: string) => string[] | null;
  onBulkAdd?: (names: string[]) => void;
  /**
   * Rows offered while the input is empty (browse mode). Without them the
   * empty-input list simply never opens. Consumer-owned content — categories,
   * a category's members, own prior entries.
   */
  idleRows?: readonly TermComboboxHit[];
  /** Quiet non-option note under the idle rows (e.g. "refine with a search"). */
  idleNote?: string;
  /**
   * Shown instead of options when the row set settles at zero — a settled
   * zero-hit search with no create row, or empty-input browse whose consumer
   * supplied zero idle rows. Keeps the listbox mounted so the close path
   * stays blur/Escape (`onOpenChange(false)` always fires). Omitted = the
   * list unmounts silently as before. Consumer-owned copy.
   */
  emptyNote?: string;
  /** Open/close transitions, e.g. to reset consumer browse state on close. */
  onOpenChange?: (open: boolean) => void;
  disabled?: boolean;
  /** Error-state border, forwarded to `ComboboxInput`. */
  invalid?: boolean;
  placeholder?: string;
  /** Accessible name for input and listbox; omit when an external `<label htmlFor>` names the input. */
  ariaLabel?: string;
  id?: string;
  "aria-describedby"?: string;
  /**
   * Root wrapper classes. The root is `relative`, so the listbox opens under
   * the input at the input's width; a consumer that passes `static` hands the
   * anchoring to its own positioned ancestor (a row the list should span).
   */
  className?: string;
  /** Extra input classes (e.g. `h-control` inside mixed input/select form rows). */
  inputClassName?: string;
  /** The input itself, for a consumer that hands the focus to it (a chip list's last remove). */
  inputRef?: Ref<HTMLInputElement>;
  "data-testid"?: string;
}

/**
 * One walkable listbox row: a search hit (with its ordinal among the hits, the
 * number outside readers address it by) or the create-as-typed row.
 */
type TermComboboxRow = { kind: "hit"; hit: TermComboboxHit; ordinal: number } | { kind: "create" };

/**
 * The walk's resting position is derived, not stored: `null` means "the first
 * hit" (the create row when it is the only row), which moves with the row set
 * as a search settles — or "no row" for `restOn="input"` and before anything
 * is typed. A number is an explicit ↑↓ position.
 */
const REST = null;
const NO_ROW = -1;

const SEARCH_DEBOUNCE_MS = 300;
/** Delay listbox close after blur long enough to receive an option click. */
export const BLUR_CLOSE_MS = 150;

export function TermCombobox({
  mode,
  value,
  onValueChange,
  searchPath,
  parseHits,
  searchRows,
  normalizeTerm,
  onPick,
  createLabel,
  createSublabel,
  canCreate,
  onCreate,
  createPosition = "trailing",
  createAfterSettle = false,
  restOn = "firstHit",
  splitBulkText,
  onBulkAdd,
  idleRows,
  idleNote,
  emptyNote,
  onOpenChange,
  disabled,
  invalid,
  placeholder,
  ariaLabel,
  id,
  "aria-describedby": ariaDescribedBy,
  className,
  inputClassName,
  inputRef,
  "data-testid": testId,
}: TermComboboxProps) {
  const { t } = useTranslation("common");
  const listboxId = useId();
  const [internalQuery, setInternalQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState<number | typeof REST>(REST);
  /** The list the field's focus opened has not been typed into since: the walk rests on no row. */
  const [untyped, setUntyped] = useState(false);
  const fetcher = useFetcher<unknown>();
  const searchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const blurTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Raw input for the last dispatched search, used to suppress stale results. */
  const dispatchedQuery = useRef<string | null>(null);
  /** The answer that stood on the fetcher when the last search was dispatched: an earlier query's. */
  const dispatchedOver = useRef<unknown>(undefined);
  const latestData = useRef<unknown>(undefined);
  const [, redraw] = useState(0);
  /** Feeds the IME guard's Safari shape: an Enter right after `compositionend`. */
  const lastCompositionEnd = useRef<number | null>(null);
  /** True during IME composition — the bulk split must not fire mid-compose. */
  const composing = useRef(false);
  /** An ↑↓ press moved the walk: the row it landed on is brought into view after the draw. */
  const walked = useRef(false);

  // Unmount: never let a debounced fetch or a pending close fire afterwards.
  useEffect(
    () => () => {
      if (searchTimer.current !== null) clearTimeout(searchTimer.current);
      if (blurTimer.current !== null) clearTimeout(blurTimer.current);
    },
    [],
  );

  latestData.current = fetcher.data;
  const query = mode === "single" ? (value ?? "") : internalQuery;
  const trimmed = query.trim();
  // `fetcher.load` aborts the previous request, so idle data belongs to
  // `dispatchedQuery`. Expose it only while that query still matches input.
  // During debounce or flight, treat hits as absent so Enter and clicks cannot
  // select results the user cannot see — except a re-read of the same text,
  // whose last answer stays on show (`rereading`).
  // The router publishes a started read's state a pass late: until then the
  // fetcher still looks idle over the previous query's answer. That answer is
  // the one that stood at the dispatch, so it is never taken for this query's.
  // A text past the routes' ceiling is never sent: once typed it is settled
  // with no hits, and nothing the fetcher holds is this text's answer.
  const overCeiling =
    searchRows === undefined &&
    searchPath !== undefined &&
    query.length > SUGGESTION_QUERY_MAX_LENGTH;
  /** The rows come from the route's answers on the fetcher. */
  const fetched = searchRows === undefined && !overCeiling;
  const settled =
    searchRows !== undefined ||
    (overCeiling
      ? dispatchedQuery.current === query
      : fetcher.state === "idle" &&
        fetcher.data !== undefined &&
        dispatchedQuery.current === query &&
        fetcher.data !== dispatchedOver.current);
  const isBrowsing = trimmed === "";
  // The answer that last arrived for what is typed now. A clock's pass that
  // begins while this text is being read again cancels that read and issues
  // it once more; when that one fails, the candidates on show are still this
  // text's, so they stay and nothing is said (`heardReadFailure`). A failure
  // of the read the typing started has no such answer under it and is said
  // as before.
  const arrivedFor = useRef<{ query: string; data: unknown } | null>(null);
  if (settled && fetched && !isReadFailed(fetcher.data)) {
    arrivedFor.current = { query, data: fetcher.data };
  }
  const kept =
    arrivedFor.current !== null && arrivedFor.current.query === query ? arrivedFor.current : null;
  const heard = useHeardReadFailure(settled && fetched ? fetcher.data : undefined, {
    scope: query,
    hasContent: kept !== null,
    settled,
  });
  // The search for what is typed now came back as "could not be read" — never
  // an earlier text's failure, which `settled` already keeps off this one.
  const readFailed = !isBrowsing && heard.failure !== null;
  /** The text whose failed read the list last said its line for. */
  const saidFor = useRef<string | null>(null);
  if (settled && searchRows === undefined) saidFor.current = readFailed ? query : null;
  // The same text is being read again — the same text typed back, or that
  // read issued again by a write or a pass on the page (a read at rest is
  // never re-read, `typed-suggestion-revalidate.ts`): the router holds that
  // read as in flight,
  // and the answer that last arrived for THIS text is still the one on show,
  // so the list stays as that answer drew it until the next one lands.
  // Another text never borrows it (`kept` is this text's or nothing), and a
  // list that was saying its failed-read line is not handed candidates back.
  const rereading =
    !settled && kept !== null && dispatchedQuery.current === query && saidFor.current !== query;
  /** This text's answer is on hand: the one that just settled, or the one kept through its re-read. */
  const known = settled || rereading;
  const answered = rereading || isReadFailed(fetcher.data) ? kept?.data : fetcher.data;
  const hits = isBrowsing
    ? []
    : searchRows !== undefined
      ? searchRows(trimmed)
      : fetched && known && !readFailed
        ? (parseHits?.(answered) ?? [])
        : [];
  const normalizedInput = normalizeTerm(trimmed);
  // The gate: an exact normalized hit makes picking from
  // the list the honest path, so the create row only appears without one. A
  // row the route pinned as exact counts even when its shown label is in
  // another language than the typed word.
  const exactHitShown = hits.some(
    (hit) =>
      hit.exact === true || hit.matchTexts.some((text) => normalizeTerm(text) === normalizedInput),
  );
  const createShown =
    createLabel !== undefined &&
    trimmed !== "" &&
    (!createAfterSettle || (known && !readFailed)) &&
    !exactHitShown &&
    (canCreate === undefined || canCreate(trimmed));
  // Empty input offers the consumer's idle rows (browse); any text switches
  // to search — the client mirror of the route's q-over-group priority.
  const toRow = (hit: TermComboboxHit, ordinal: number): TermComboboxRow => ({
    kind: "hit",
    hit,
    ordinal,
  });
  const createRows: TermComboboxRow[] = createShown ? [{ kind: "create" }] : [];
  const rows: TermComboboxRow[] = isBrowsing
    ? (idleRows ?? []).map(toRow)
    : createPosition === "leading"
      ? [...createRows, ...hits.map(toRow)]
      : [...hits.map(toRow), ...createRows];
  // Where the walk rests: the first hit, which a leading create row pushes to
  // index 1; the create row itself only when it is the whole list.
  const isFirstHitPushed = createPosition === "leading" && createShown && hits.length > 0;
  // `NO_ROW` when the walk rests on the typed text itself, or when nothing has
  // been typed yet (the docblock).
  const restIndex = restOn === "input" || isBrowsing || untyped ? NO_ROW : isFirstHitPushed ? 1 : 0;
  const noteShown = isBrowsing && idleNote !== undefined;
  // A SETTLED zero-row set (not a debounce/flight gap, where rows are merely
  // unknown): search settled at zero hits with the create row gated off, or
  // the consumer's empty-input browse produced zero idle rows.
  const settledEmpty =
    rows.length === 0 && !readFailed && (isBrowsing ? idleRows !== undefined : known);
  // With `emptyNote`, a settled-empty list stays mounted showing the note, so
  // closing always goes through blur/Escape's `close()` and consumer browse
  // state can never wedge on a silent unmount.
  // A failed read keeps it mounted the same way, to say its one line.
  const listOpen =
    open && (rows.length > 0 || readFailed || (settledEmpty && emptyNote !== undefined));
  const readFailedNote = t("error.readFailed", {
    defaultValue: "Could not load. Check your connection and try again.",
  });
  const clampedIndex = Math.min(activeIndex ?? restIndex, Math.max(rows.length - 1, 0));
  const activeRow = clampedIndex === NO_ROW ? undefined : rows[clampedIndex];
  const optionId = (index: number) => `${listboxId}-option-${index}`;
  const activeOptionId = listOpen && activeRow !== undefined ? optionId(clampedIndex) : undefined;
  // Only an ↑↓ press brings its row into view — the box, and the page when the
  // box runs past the window's edge. Opening the list or retyping never does:
  // a list that merely opened must not move the page under the person.
  useEffect(() => {
    if (!walked.current) return;
    walked.current = false;
    if (activeOptionId === undefined) return;
    // `?.()`: a DOM without layout (the component tests') has no such method.
    document.getElementById(activeOptionId)?.scrollIntoView?.({ block: "nearest" });
  });

  function updateOpen(next: boolean) {
    setOpen(next);
    onOpenChange?.(next);
  }

  function close() {
    updateOpen(false);
    setActiveIndex(REST);
  }

  function activate(row: TermComboboxRow) {
    if (row.kind === "hit" && row.hit.keepOpen === true) {
      // In-list navigation (a browse category): hand over to the consumer's
      // next row set with the walk back at the top.
      onPick(row.hit);
      setActiveIndex(REST);
      return;
    }
    if (row.kind === "hit") onPick(row.hit);
    else onCreate?.(trimmed);
    if (mode === "multi") setInternalQuery("");
    close();
  }

  /**
   * The bulk fast path: when the consumer's splitter claims the text (a typed
   * delimiter or a delimited paste), clear the input, hand the whole batch
   * over, and skip normal typing.
   */
  function consumeBulk(raw: string): boolean {
    if (splitBulkText === undefined) return false;
    const names = splitBulkText(raw);
    if (names === null) return false;
    if (mode === "multi") setInternalQuery("");
    else onValueChange?.("");
    if (names.length > 0) onBulkAdd?.(names);
    close();
    return true;
  }

  function handlePaste(event: React.ClipboardEvent<HTMLInputElement>) {
    if (splitBulkText === undefined) return;
    // Intercept BEFORE the input sanitizes the text — an <input> strips
    // pasted newlines, which are a delimiter the splitter must still see.
    const target = event.currentTarget;
    const pasted = event.clipboardData.getData("text");
    const start = target.selectionStart ?? target.value.length;
    const end = target.selectionEnd ?? target.value.length;
    const next = `${target.value.slice(0, start)}${pasted}${target.value.slice(end)}`;
    if (consumeBulk(next)) event.preventDefault();
  }

  function handleChange(event: ChangeEvent<HTMLInputElement>) {
    const next = event.target.value;
    // A typed delimiter commits the batch; never mid-composition.
    if (!composing.current && consumeBulk(next)) return;
    if (mode === "single") onValueChange?.(next);
    else setInternalQuery(next);
    setUntyped(false);
    setActiveIndex(REST);
    if (searchTimer.current !== null) clearTimeout(searchTimer.current);
    if (next.trim() === "") {
      // Erasing back to empty is an empty-input expansion: idle rows (browse
      // categories, own prior entries) take over; without them, close.
      if ((idleRows ?? []).length === 0) close();
      return;
    }
    updateOpen(true);
    if (searchRows !== undefined || searchPath === undefined) return;
    if (next.length > SUGGESTION_QUERY_MAX_LENGTH) {
      // Not sent (the docblock): marking it asked settles it as no hits now.
      dispatchedQuery.current = next;
      return;
    }
    searchTimer.current = setTimeout(() => {
      // Draw once first: the router hands a fetcher's answer over at a draw,
      // and one that landed since the last draw is an earlier text's too.
      flushSync(() => redraw((drawn) => drawn + 1));
      dispatchedQuery.current = next;
      dispatchedOver.current = latestData.current;
      fetcher.load(`${searchPath}?q=${encodeURIComponent(next)}`);
    }, SEARCH_DEBOUNCE_MS);
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLInputElement>) {
    // While composing, the IME owns the keys (candidate navigation/commit).
    if (event.nativeEvent.isComposing && event.key !== "Enter") return;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (!open) updateOpen(true);
      // Nothing to walk yet (a debounce gap): stay at rest so the settled
      // list still opens on its first hit.
      else if (rows.length > 0) walkTo(Math.min(clampedIndex + 1, rows.length - 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      // ↑ walks below the resting row: with a leading create row that is
      // where the typed word's own row lives. A walk resting on the typed
      // text goes back to it from the first row and stops there.
      walkTo(Math.max(clampedIndex - 1, Math.min(restIndex, 0)));
    } else if (event.key === "Escape") {
      // Escape only closes the list (suppress the search input's native
      // clear); focus never left the input, so it stays there.
      event.preventDefault();
      close();
    } else if (event.key === "Enter") {
      // Enter must never reach a wrapping form, IME commit included — keep
      // the unconditional preventDefault ahead of the guard (a bare return
      // would let a keyCode-229 or post-composition Enter submit the form).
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
      if (listOpen && activeRow !== undefined) activate(activeRow);
      // No row selected: the typed text is the answer, so the list — its
      // read-failed line and a search still on its way included — closes.
      // A `firstHit` field with no row selected (nothing typed yet) does
      // nothing: the answer is a row, and none was chosen.
      else if (restOn === "input" && open) close();
    }
  }

  /**
   * An explicit position is kept only while it differs from the resting row:
   * a walk that lands back on rest (or one pressed in the debounce gap, when
   * the only row is rest) stays derived, so a list that settles afterwards
   * still opens on its first hit rather than on a pinned index 0.
   */
  function walkTo(index: number) {
    // A press that moves nothing (↓ on the last row) draws nothing, so it must
    // not leave a scroll owed to whatever draws next.
    if (index !== clampedIndex) walked.current = true;
    setActiveIndex(index === restIndex ? REST : index);
  }

  function handleBlur() {
    if (blurTimer.current !== null) clearTimeout(blurTimer.current);
    blurTimer.current = setTimeout(close, BLUR_CLOSE_MS);
  }

  function handleFocus() {
    // Back in the field before the close that leaving it booked: the person
    // is here again, so that close must not shut the list under them.
    if (blurTimer.current !== null) clearTimeout(blurTimer.current);
    blurTimer.current = null;
    // A list this focus opens over the field's value (single mode) has had
    // nothing typed into it: it opens with no row selected. Text a multi field
    // kept from before is typed text, so its walk rests as typed text does.
    // A list still open (the booked close above) keeps its walk.
    if (!open && mode === "single") setUntyped(true);
    updateOpen(true);
  }

  // The row is its own 44×44 seat on a coarse pointer and centres its line
  // vertically (D-278); the inner line keeps the label and the sublabel on one
  // baseline, pushed to the two edges, while the two fit. When they do not,
  // the sublabel moves to a line of its own, and a text longer than the line
  // folds inside itself (D-316).
  const rowClasses =
    "coarse-hit-target flex w-full cursor-pointer items-center rounded-input border-0 bg-transparent px-3 py-1.5 text-left text-body text-fg";
  const rowLineClasses = "flex min-w-0 flex-1 flex-wrap items-baseline justify-between gap-x-2";
  const rowLabelClasses = "wrap-anywhere";
  const rowSublabelClasses = "wrap-anywhere text-fg-muted text-meta";

  return (
    <div className={cn("relative", className)}>
      <ComboboxInput
        ref={inputRef}
        id={id}
        data-testid={testId === undefined ? undefined : `${testId}-input`}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        placeholder={placeholder}
        disabled={disabled}
        invalid={invalid}
        className={inputClassName}
        expanded={listOpen}
        // While the list is on screen the next Escape is this field's: a
        // face around it must not close on it (`overlay-escape.ts`).
        {...(listOpen ? USES_ESCAPE_MARK : {})}
        controls={listboxId}
        activeDescendant={activeOptionId}
        value={query}
        onChange={handleChange}
        onPaste={handlePaste}
        onKeyDown={handleKeyDown}
        onFocus={handleFocus}
        onBlur={handleBlur}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={(event) => {
          composing.current = false;
          lastCompositionEnd.current = Date.now();
          // An IME-committed delimiter (、) lands here, not in onChange.
          consumeBulk(event.currentTarget.value);
        }}
      />
      {listOpen ? (
        <div
          id={listboxId}
          role="listbox"
          aria-label={ariaLabel}
          // Never a Tab stop: a browser makes a scrolling box with no tabbable
          // child one, and this box closes on the input's blur — focus would
          // land on it and vanish with it. The rows are walked by ↑↓ from the
          // input (`aria-activedescendant`), so Tab goes on to the next control.
          tabIndex={-1}
          // A press on the box itself — its padding, its scrollbar — keeps focus
          // in the input like a press on a row does, so the box stays open and
          // the scrollbar can be dragged.
          onMouseDown={(event) => event.preventDefault()}
          data-testid={testId === undefined ? undefined : `${testId}-listbox`}
          // `scroll-py-1`: a row brought into view keeps the box's own padding
          // showing, so the first row scrolls all the way back to the top.
          className="absolute z-40 mt-1 flex max-h-64 w-full scroll-py-1 flex-col gap-0.5 overflow-y-auto rounded-input border border-border bg-surface p-1"
        >
          {rows.map((row, index) => (
            <button
              key={row.kind === "hit" ? `hit:${row.hit.id}` : "create"}
              id={optionId(index)}
              type="button"
              role="option"
              aria-selected={index === clampedIndex}
              tabIndex={-1}
              data-testid={
                testId === undefined
                  ? undefined
                  : row.kind === "hit"
                    ? `${testId}-option-${row.ordinal}`
                    : `${testId}-create`
              }
              className={cn(
                rowClasses,
                "hover:bg-ink-tint",
                index === clampedIndex ? "bg-ink-tint" : null,
              )}
              // Prevent focus movement so a click selects before the blur close.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => activate(row)}
            >
              <span className={rowLineClasses}>
                {row.kind === "hit" ? (
                  <>
                    <span className={rowLabelClasses}>{row.hit.label}</span>
                    {row.hit.sublabel !== undefined ? (
                      <span className={rowSublabelClasses}>{row.hit.sublabel}</span>
                    ) : null}
                  </>
                ) : (
                  <>
                    <span className={rowLabelClasses}>{createLabel?.(trimmed)}</span>
                    {createSublabel !== undefined ? (
                      <span className={rowSublabelClasses}>{createSublabel}</span>
                    ) : null}
                  </>
                )}
              </span>
            </button>
          ))}
          {readFailed ? (
            // Visual hint only: a listbox may own options — the status below reads it.
            <p
              aria-hidden="true"
              data-testid={testId === undefined ? undefined : `${testId}-read-failed-note`}
              className="m-0 px-3 py-1.5 text-fg-muted text-meta"
            >
              {readFailedNote}
            </p>
          ) : null}
          {settledEmpty ? (
            // Visual hint only: a listbox may own options — hide from AT.
            <p
              aria-hidden="true"
              data-testid={testId === undefined ? undefined : `${testId}-empty-note`}
              className="m-0 px-3 py-1.5 text-fg-muted text-meta"
            >
              {emptyNote}
            </p>
          ) : null}
          {noteShown ? (
            // Visual hint only: a listbox may own options — hide from AT.
            <p
              aria-hidden="true"
              data-testid={testId === undefined ? undefined : `${testId}-idle-note`}
              className="m-0 px-3 py-1.5 text-fg-muted text-meta"
            >
              {idleNote}
            </p>
          ) : null}
        </div>
      ) : null}
      {searchPath === undefined ? null : (
        // Resident, so the line is announced when it arrives; empty otherwise.
        <p
          role="status"
          data-testid={testId === undefined ? undefined : `${testId}-read-failed-status`}
          className="sr-only"
        >
          {readFailed && open ? readFailedNote : ""}
        </p>
      )}
    </div>
  );
}
