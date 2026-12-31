// What holds a native stack (docs/decisions/0150) from merging, implemented once
// and shared by the whole-stack merge driver and the pull-request watcher so the
// two can never classify one phenomenon two ways.
//
// A stack merges WHOLE: `automerge-stack.mjs` judges every open layer and merges
// only when all of them pass, so the merge condition is a conjunction over
// layers. A watcher asking "why is this approved, green, mergeable pull request
// still unmerged?" from its OWN row alone therefore cannot answer it for a
// stacked layer: a stack somebody deliberately held one layer down looks exactly
// like a wedge from every layer above. That is not two sides disagreeing about a
// rule — it is one side never having read the other layers.
//
// Pure functions only: nothing here runs `gh`, reads the environment, or names a
// repository. The caller holds the rows; this file holds the rule. That split is
// what lets the watcher — which holds no token beyond read — share a decision with
// a script that merges.
//
// The reason STRINGS are the ones `automerge-stack.mjs` already printed, kept
// verbatim so the driver's log is unchanged and any second consumer says the same
// words about the same state (the shape `judged-rows.mjs` uses for
// `NO_JUDGED_ROWS_REASON`). Each is a CLAUSE, not a sentence, because the callers
// do not share a subject: the driver prefixes `layer #56 …`, and a watcher naming
// one layer beside a stack number of its own needs the bare `#56 …`. The subject
// belongs to whoever is printing. `OPEN_PULLS_TRUNCATED_REASON` is the one
// exception and states why it is one: nothing printed it before, because the
// driver had no branch for the state it names.
//
// Every unreadable input answers HELD, which is the opposite of the stack
// lookup's existing posture in `watch-pr.mjs` (a failed lookup degrades to
// unstacked reporting) and deliberately so. The two mistakes are not
// symmetric. A false `automerge stalled` on a stack held on purpose repeats for
// as long as the hold lasts, and each new start of the watch burns the current
// state into a new baseline (ADR-0087), so the false event costs a window a real change can fall
// into — every time. Suppressing a real stall costs delay only, and that delay
// is already bounded by `automerge.yml`'s cron sweep, which is what
// makes the stall event an optimisation rather than a safety net. The one thing
// fail-closed must not do is go quiet: `LAYERS_UNREADABLE_REASON` is here so a
// caller that suppresses can name why, and name it DIFFERENTLY from a hold a
// person placed — "silence is never success" (docs/decisions/0087) bans the
// silent suppression, not the suppression.
import { APPROVED_LABEL, OPT_OUT_LABEL } from "./approval-convention.mjs";

/** The opt-out labels the merge driver honours (ADR-0007), spelled once in `approval-convention.mjs`. */
export { OPT_OUT_LABEL };

/**
 * What a caller says when the layer list itself could not be read, so the log
 * names the reason the fail-closed answer was taken. Deliberately unlike every
 * hold clause below: a reader has to be able to tell "somebody is holding this
 * stack" from "this watcher could not see the stack", because only the first one
 * has a person behind it.
 */
export const LAYERS_UNREADABLE_REASON = "open layer list unreadable";

/**
 * Pages of the open pull request list this rule will vouch for. A repository
 * with more open pull requests than this is not a repository whose layer set it
 * can speak to, and vouching for a truncated list is the one direction that
 * resurrects the false stall.
 *
 * ONE number, three jobs, and they have to stay one number or the readers
 * disagree about the same read: it is the count `parseOpenPullsPage` refuses to
 * exceed, the bound the merge driver runs its own paging loop to, and the
 * threshold `openPullsTruncated` below compares that loop's page count against.
 * A cap spelled per-reader would let one of them accept a read the other calls
 * unusable.
 */
export const MAX_PAGES = 20;

/**
 * Rows one page of that read asks for. `MAX_PAGES` bounds how many pages a
 * reader may take; this bounds how many rows each one holds, and the truncation
 * predicate below needs BOTH — a read that stopped at the cap is only suspect
 * when its last page came back full.
 *
 * Spelled here rather than in either caller because this endpoint has two
 * ENUMERATING readers that judge from the whole list — the merge driver acts
 * on the answer, the watcher reports on it — and a page size that drifted on one side would silently move
 * only that side's cap, which is the same two-spellings failure `OPT_OUT_LABEL`
 * above exists to end. They are not the endpoint's only readers: the automerge
 * loop reads one `base=`-filtered page to find the bottom of each stack and
 * judges no layer from it, and others read it `head=`-filtered for ONE
 * branch's pull request and legitimately ask for one row, which is why the guard on this rule pins each reader's page size by
 * NAME rather than banning every number but this one.
 * Deliberately NOT shared with the Checks/Actions paging, which has a module of
 * its own (`paged-read.mjs`): those payloads carry `total_count`, so
 * their partial-read check is an identity against a number the API supplies and
 * needs no cap rule at all.
 */
export const OPEN_PULLS_PER_PAGE = 100;

/**
 * What a caller says when the read reached the cap with a full page — the one
 * state where the list is perfectly well-formed and still not the whole list.
 *
 * Its own clause, deliberately unlike the driver's `query failed (…)` wordings:
 * a failed query returned NOTHING and a truncated one returned SOMETHING, and a
 * reader holding only the log has to be able to tell "I could not read it" from
 * "I did not read all of it". Same discipline that keeps
 * `LAYERS_UNREADABLE_REASON` apart from the hold clauses a person causes.
 *
 * It says "may be" because that is the whole of what the cap can establish: a
 * repository whose open list is exactly `MAX_PAGES × OPEN_PULLS_PER_PAGE` rows
 * long is read completely and reads identically from here. Treating the
 * ambiguous case as truncation is the fail-closed direction, and while the row
 * count moves the cost of being wrong is one delayed merge that
 * `automerge.yml`'s cron picks up on its next pass. On a repository
 * that sits AT or above the cap permanently the cron changes nothing — every
 * pass reaches the same verdict, and nothing merges. That state is not delay.
 * What it looks like from outside is the second half: the caller prints the
 * clause and exits 1, which `automerge-loop.mjs` turns into no annotation and no
 * failure, as for a list that the driver cannot parse — so the run stays GREEN and
 * the words survive only in the folded job log. Named rather than closed.
 */
export const OPEN_PULLS_TRUNCATED_REASON =
  `open pull request list may be truncated — the read reached the ${MAX_PAGES}-page cap ` +
  `with a full ${OPEN_PULLS_PER_PAGE}-row page, so it is no evidence about a stack's layers`;

/**
 * Did a manually paged read of the open pull request list stop short of the end?
 *
 * True only when the read used every page it was allowed AND the last one came
 * back full: a short final page is the endpoint saying there is no more, at any
 * page number, and a read that ended below the cap ended because of that. So a
 * complete list that happens to finish exactly on page `MAX_PAGES` is NOT
 * refused — only one whose page `MAX_PAGES` was still full.
 *
 * Why the driver cannot simply carry on with what it got: this endpoint sorts
 * by `created` DESCENDING, so the rows a clipped read loses are the OLDEST, and
 * a stack's layers are created bottom-up. What falls off is therefore the
 * BOTTOM of the stack, and what survives is a contiguous run ending at the top
 * — the exact shape `layerRunReason` passes. The structural check cannot see
 * this, by construction, because truncation is a property of the READ and not
 * of the layer set.
 *
 * A count of ZERO pages is not this rule's answer to give: "no page at all" is
 * `parseOpenPullsPage`'s refusal and an empty page is `layerRunReason`'s, and
 * both already hold. This one answers the single case neither can see.
 *
 * An input this rule cannot read answers TRUE, the same promise
 * `selectStackLayers` keeps for a non-numeric stack number: the callers derive
 * both arguments from the read itself and so can only pass integers, and where
 * a pure function here must answer without evidence it answers in the direction
 * that holds.
 *
 * @param {unknown} pages How many pages the read actually took.
 * @param {unknown} lastPageRowCount How many rows the last of them returned.
 * @returns {boolean} True when the list stops being evidence.
 */
export function openPullsTruncated(pages, lastPageRowCount) {
  if (!Number.isInteger(pages) || !Number.isInteger(lastPageRowCount)) return true;
  return pages >= MAX_PAGES && lastPageRowCount >= OPEN_PULLS_PER_PAGE;
}

/** A layer's label names, or `[]` for a row carrying no readable label array. */
export const layerLabelNames = (row) =>
  Array.isArray(row?.labels) ? row.labels.map((label) => String(label?.name)) : [];

/**
 * What a caller says when ONE layer's label array is not a list. Its own clause
 * rather than a silence, because `[]` would be read as "no opt-out label and no
 * approval" — a hold for the wrong reason, named as if the row were legible.
 */
export const LABELS_UNREADABLE_REASON = "has no readable label list";

/** The opt-out label this layer wears, or `null`. */
export const optOutLabelOf = (row) =>
  layerLabelNames(row).find((name) => OPT_OUT_LABEL.test(name)) ?? null;

/**
 * Why this ONE layer holds the stack, or `null` when it is ready.
 *
 * Order matters and matches the driver's: draft, then the label questions
 * (opt-out, then approval), then head SHA — the first reason found is the reason
 * reported. An unreadable label array precedes both label questions because it
 * answers neither.
 *
 * @param {unknown} row One open pull request row.
 * @returns {string | null} The clause, or null when this layer is ready.
 */
export function layerHoldReason(row) {
  if (row?.draft) return `is a draft — mark it ready (gh pr ready ${row?.number})`;
  // Before any label question: an unreadable label array answers neither of
  // them, and answering "ready" off one is the fail-open direction (see
  // `LABELS_UNREADABLE_REASON`).
  if (!Array.isArray(row?.labels)) return LABELS_UNREADABLE_REASON;
  const optOut = optOutLabelOf(row);
  if (optOut) return `carries opt-out label "${optOut}" (holds it and every layer above)`;
  if (!layerLabelNames(row).includes(APPROVED_LABEL)) return `lacks ${APPROVED_LABEL}`;
  if (!row?.head?.sha) return "has no head SHA";
  return null;
}

/**
 * The rows belonging to one stack, in bottom-to-top order.
 *
 * Membership is the `stack.number` alone, exactly as the driver read it: a row
 * whose position is missing or unnumbered STAYS in the set rather than being
 * filtered out, so `layerRunReason` below sees it and refuses. Dropping it would
 * make a set with a hole look contiguous, which is the fail-open direction.
 *
 * A stack number that is not a number selects NOTHING, rather than matching
 * every row whose `stack` key is absent — which is both wrong and the one input
 * that made the comparator below throw instead of answer. Both callers validate
 * the number before they get here, so this is the pure function keeping its own
 * promise: empty falls through to `layerRunReason`, which holds.
 *
 * @param {unknown} rows Open pull request rows.
 * @param {unknown} stackNumber The stack's own number (not a pull request number).
 */
export const selectStackLayers = (rows, stackNumber) =>
  typeof stackNumber !== "number"
    ? []
    : (Array.isArray(rows) ? rows : [])
        .filter((row) => row?.stack?.number === stackNumber)
        .sort((a, b) => a.stack.position - b.stack.position);

function isContiguousPosition(index, position, positions) {
  return index === 0 || position === positions[index - 1] + 1;
}

/**
 * Why this layer SET holds the stack structurally, or `null`.
 *
 * Merged layers vanish from the bottom only — stacks merge bottom-up — so the
 * open layers must be one contiguous run ending at the top. A gap or a missing
 * top is a state neither caller understands, and not understanding it is a
 * reason to wait rather than a reason to act.
 *
 * @param {readonly unknown[]} layers Sorted layers, as `selectStackLayers` returns.
 * @param {unknown} stackSize The stack's declared size.
 */
export function layerRunReason(layers, stackSize) {
  if (!Array.isArray(layers) || layers.length === 0) return "no open layers found for the stack";
  const positions = layers.map((row) => row?.stack?.position);
  const contiguous = positions.every((position, index) =>
    isContiguousPosition(index, position, positions),
  );
  if (!contiguous || positions[positions.length - 1] !== stackSize) {
    return `open layers are not a contiguous run to the top (positions [${positions.join(",")}], size ${stackSize})`;
  }
  return null;
}

/**
 * The positions a gap diagnosis has to look up when `layerRunReason` refuses a
 * non-contiguous run: every position from just above the lowest OPEN
 * layer up to the declared top that is absent from the open set. Positions
 * BELOW the lowest open layer are excluded by the same fact `layerRunReason`
 * leans on — merged layers legitimately vanish from the bottom only — so a
 * hole above that line is a layer that left the open set the wrong way. The
 * missing-top shape is included: it is exactly what the empty-diff accident in
 * ADR-0150 left behind (the top layer's PR auto-marked merged on an empty diff,
 * open layers 1..3 of 4).
 *
 * An empty or unreadable layer set answers `[]`: with no open anchor there is
 * no line to measure gaps above, and complete convergence is the sibling net's
 * catch (`verify-stack-sync.mjs`, at the sync itself).
 *
 * @param {readonly unknown[]} layers Sorted open layers, as `selectStackLayers` returns.
 * @param {unknown} stackSize The stack's declared size.
 * @returns {number[]} Gap positions, ascending.
 */
export function gapPositions(layers, stackSize) {
  if (!Array.isArray(layers) || !Number.isInteger(stackSize)) return [];
  const open = layers.map((row) => row?.stack?.position).filter(Number.isInteger);
  if (open.length === 0) return [];
  const gaps = [];
  for (let position = Math.min(...open) + 1; position <= stackSize; position += 1) {
    if (!open.includes(position)) gaps.push(position);
  }
  return gaps;
}

/**
 * The clause naming the empty-diff accident's shape (ADR-0150), spelled once so the driver's
 * diagnosis and any second reader say the same words about the same state.
 */
export const EMPTY_MERGED_LAYER_CLAUSE =
  "a middle layer marked merged on an empty diff — its content has not reached main";

/**
 * Is this full pull request row a layer GitHub auto-marked merged on an empty
 * diff (ADR-0150: the sync converged the layer's ref, the PR's diff went empty,
 * and GitHub marked it merged before its content reached main)?
 *
 * Needs the SINGLE-pull-request payload: the list rows carry no
 * `additions`/`deletions` (measured — the reason the diagnosis reads one PR
 * per gap instead of leaning on the list). Answers `null` when `merged` is
 * true but the counters are unreadable — the caller prints "undetermined" rather
 * than guessing in either direction — and `false` for anything not merged,
 * which includes a closed-without-merge layer (a different accident, not this
 * diagnosis's subject).
 *
 * @param {unknown} row One full pull request payload.
 * @returns {boolean | null} True = the accident shape; null = unreadable.
 */
export function emptyMergedDiff(row) {
  if (row?.merged !== true) return false;
  const { additions, deletions } = row;
  if (!Number.isInteger(additions) || !Number.isInteger(deletions)) return null;
  return additions + deletions === 0;
}

/**
 * The open pull request list as rows — or `null` for anything that is not one.
 *
 * The shape is checked because a
 * subprocess's exit status is all that separates a list from an error body
 * unless somebody looks at the bytes, and the real client prints a 404 body to
 * STDOUT. So the accepted shape is narrow — one JSON array of objects per line,
 * which is what one page looks like — and everything else answers "unreadable",
 * which answers "held".
 *
 * NO pages at all is on the unreadable side too, and that is not a special case
 * being smuggled in: the caller is itself an open pull request, so a list that
 * contains nothing cannot be a list of the open pull requests. The empty
 * ARRAY, by contrast, parses fine and is left for `layerRunReason` to refuse
 * with a structural reason, because "one page, zero rows" is a different
 * observation from "no answer".
 *
 * @param {unknown} stdout The raw output, one page per line.
 * @returns {object[] | null} The rows in order, or null when unreadable.
 */
export function parseOpenPullsPage(stdout) {
  if (typeof stdout !== "string") return null;
  const rows = [];
  let pageCount = 0;
  for (const line of stdout.split("\n")) {
    const page = line.trim();
    if (page === "") continue;
    let parsed;
    try {
      parsed = JSON.parse(page);
    } catch {
      return null;
    }
    if (!Array.isArray(parsed)) return null;
    pageCount += 1;
    if (pageCount > MAX_PAGES) return null;
    for (const row of parsed) {
      const isNotJsonObject = row === null || typeof row !== "object" || Array.isArray(row);
      if (isNotJsonObject) return null;
      rows.push(row);
    }
  }
  return pageCount === 0 ? null : rows;
}

/**
 * The path, below `repos/{owner}/{repo}/`, of the open pull request list
 * filtered to one head branch: the read that answers whether ONE pull request is
 * a stack layer. `null` when the head label is not a non-empty string, which
 * the callers read as an unreadable membership.
 *
 * Membership is read off a LIST row because that is where GitHub kept
 * answering it: on 2026-12-15 the single pull request read went without the
 * `stack` key for hours, then carried it again, while the open, closed and
 * `head=`-filtered list rows carried it throughout (ADR-0150). Spelled here,
 * once, so its readers ask the same question; the repository prefix is
 * the caller's, because this file names none.
 *
 * @param {unknown} headLabel The pull request's `head.label` (`owner:branch`).
 * @returns {string | null}
 */
export function headOpenPullsPath(headLabel) {
  if (typeof headLabel !== "string" || headLabel === "") return null;
  return `pulls?state=open&head=${encodeURIComponent(headLabel)}&per_page=${OPEN_PULLS_PER_PAGE}`;
}

/** What a membership read says when the rows are not a list. */
export const MEMBERSHIP_LIST_UNREADABLE_REASON = "membership list unreadable";

/**
 * What a membership read says when the list holds no row for the pull request.
 * The caller is itself open, so a list without it cannot be the evidence.
 */
export const MEMBERSHIP_ROW_MISSING_REASON = "no row for the pull request in the open list";

/** What a membership read says when the row's `stack` is present but not a stack. */
export const MEMBERSHIP_MALFORMED_REASON = "stack object malformed";

const isPositiveInteger = (value) => Number.isSafeInteger(value) && value > 0;

/**
 * Is pull request `pr` a stack layer, read off list rows?
 *
 * Three answers, and the third is not the second. `stacked` carries the
 * membership; `unstacked` is a row that carries no `stack` key (or `null`),
 * which is how a pull request in no stack reads; `unreadable` is everything
 * this rule cannot vouch for — rows that are not a list, a list without the
 * pull request's own row, or a `stack` whose number, position or size is not a
 * positive integer or whose position exceeds its size. Each caller already has
 * its own posture for an unreadable lookup, and none of them may take it for
 * "not stacked" in silence.
 *
 * @param {unknown} rows Open pull request rows (the whole list or a `head=` page).
 * @param {unknown} pr The pull request number, as a number or a decimal string.
 * @returns {{ state: "stacked", stack: { number: number, position: number, size: number, base: { ref: unknown } } }
 *   | { state: "unstacked" }
 *   | { state: "unreadable", reason: string }}
 */
export function stackMembership(rows, pr) {
  if (!Array.isArray(rows))
    return { state: "unreadable", reason: MEMBERSHIP_LIST_UNREADABLE_REASON };
  const row = rows.find((candidate) => String(candidate?.number) === String(pr));
  if (row === undefined) return { state: "unreadable", reason: MEMBERSHIP_ROW_MISSING_REASON };
  const stack = row?.stack;
  if (stack === undefined || stack === null) return { state: "unstacked" };
  const isWellFormed =
    isPositiveInteger(stack?.number) &&
    isPositiveInteger(stack?.position) &&
    isPositiveInteger(stack?.size) &&
    stack.position <= stack.size;
  if (!isWellFormed) return { state: "unreadable", reason: MEMBERSHIP_MALFORMED_REASON };
  return {
    state: "stacked",
    stack: {
      number: stack.number,
      position: stack.position,
      size: stack.size,
      base: { ref: stack.base?.ref },
    },
  };
}

/**
 * Is anything holding this stack, and what?
 *
 * The composite for a caller watching ONE layer: shape check, membership,
 * structure, then each sibling layer in bottom-to-top order — the first hold
 * found is the one reported, because it is the lowest, and a stack merges
 * bottom-up.
 *
 * `watchedPr` is skipped rather than judged. A caller watching one layer already
 * has that layer's draft flag, opt-out label, approval and head SHA in its own
 * merge condition, so reaching this rule means they are clear; and its labels are
 * the one thing such a caller's log already prints every poll. What no line
 * anywhere reports is the SIBLINGS' state, and that is what this answers.
 *
 * A list that does not contain `watchedPr` is unreadable rather than structurally
 * broken: the one row this rule can verify against its own arguments is missing,
 * so nothing else in the list is evidence either.
 *
 * @param {{ pages?: unknown, stack?: unknown, watchedPr?: unknown }} input
 * @returns {{ pr: number | null, reason: string } | null} The hold, or null.
 */
export function stackHoldReason({ pages, stack, watchedPr } = {}) {
  const rows = parseOpenPullsPage(pages);
  if (rows === null) return { pr: null, reason: LAYERS_UNREADABLE_REASON };
  const layers = selectStackLayers(rows, stack?.number);
  const runReason = layerRunReason(layers, stack?.size);
  if (runReason !== null) return { pr: null, reason: runReason };
  const isWatched = (row) => String(row?.number) === String(watchedPr);
  if (watchedPr !== undefined && !layers.some(isWatched)) {
    return { pr: null, reason: LAYERS_UNREADABLE_REASON };
  }
  for (const row of layers) {
    if (isWatched(row)) continue;
    const reason = layerHoldReason(row);
    if (reason !== null) return { pr: row?.number ?? null, reason };
  }
  return null;
}
