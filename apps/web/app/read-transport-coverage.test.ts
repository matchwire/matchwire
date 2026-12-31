import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { redirect } from "react-router";
import ts from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { coreRoutes } from "./routes";
import { thrownRouteError } from "./components/shell/route-error-test-fixture";
import {
  armDecisionAckRevalidation,
  disarmDecisionAckRevalidation,
} from "./lib/selection-revalidate";
import { beginTimedReread, endTimedReread, type TimedRereadRouter } from "./lib/timed-reread";
import { shouldRevalidateTypedSuggestions } from "./lib/typed-suggestion-revalidate";
import {
  clearLastSend,
  guardRead,
  guardTransport,
  isReadFailed,
  readLastSend,
  TRANSPORT_FAILED_STATUS,
} from "./lib/transport-failure";

/**
 * Read→transport coverage (the write ledger's discipline,
 * `write-transport-coverage.test.ts`, applied to the reads a part of a page
 * starts itself; design README §8, D-295). A part reads another route with a
 * fetcher — a typeahead's suggestions, an opened panel's body, a fit check —
 * and the router hands a failed read to the boundary of the page the part is
 * drawn in, replacing the page and what was typed into it. The route that is
 * read is the one place that can answer instead: its `clientLoader`
 * (`guardRead(serverLoader)`, three lines in the route's own `Route` types)
 * turns a read that never reached the server's answer into `ReadFailed`, and
 * the part says so in its own seat.
 *
 * Two tables, tied to each other:
 *
 * - {@link READERS}: every file under `app/` that names a `.load` — a call,
 *   or the function handed to a ref and called later; counted with the
 *   TypeScript parser, so a new read, or one that went away, is a red row —
 *   and the route modules each one reads. {@link POST_READERS} names the
 *   read that travels as a POST.
 * - {@link READ_POSTURE}: every route module those files read. `guarded` —
 *   the module exports the `clientLoader` and the part reads its answer — or
 *   `pending`, named after the issue that owns it, where a failed read still
 *   takes the page. A guarded module that is a page too is in
 *   {@link PANEL_READ_ONLY}: it guards the read a panel marks and no other.
 *   The read carried as a POST is guarded in its `clientAction`
 *   (`guardPostedRead(serverAction)`): the same answer on a 503, so no loader
 *   re-runs behind it, and the page's last cut-off send left alone.
 *
 * Both directions are complete: a route module with a `clientLoader` (or a
 * `clientAction` through `guardPostedRead`) and no `guarded` row, a `guarded`
 * row without one, a row no reader names, a reader naming a module with no
 * row, and a row with no file all fail. The guarded modules' client seats
 * are then run as one table: the table IS the ledger's `guarded` set.
 *
 * A third table is the page's OWN read, started by a clock:
 *
 * - {@link TIMED_REREADERS}: every file under `app/` that sets an interval
 *   and holds the router's `revalidate` — found with the parser — and its
 *   posture. `kept`: a re-read that reaches no answer leaves the page as it
 *   is (`lib/timed-reread.ts`); or `pending`, named after the issue that
 *   owns it, where it still takes the page.
 * - No other input is listed by hand (the expectations pin what the walk
 *   finds). The pages a `kept` clock runs on are the pages whose modules,
 *   the root and every layout above them included, import — or re-export —
 *   a file that takes the clock's hook, or a hook of the same file that
 *   calls it, however far down. The
 *   modules a pass over such a page reads are the ones whose own
 *   `shouldRevalidate` says so, asked with what that clock's source raises
 *   around its pass (the ack-refresh latch, the timed mark) and nothing
 *   else. The modules that keep their page are found by
 *   running them: each `clientLoader` in the app is handed a read that fails
 *   during a marked pass, under every id the route table gives its module.
 *   The union over the kept clocks and the keeping modules must be the
 *   same set.
 *
 *   A keeping `clientLoader` answers with the route's own data and never
 *   with `ReadFailed`, so it has no row in {@link READ_POSTURE}; no module
 *   is in both tables.
 *
 *   The same pass re-reads the parts' fetchers — those whose route does
 *   not sit it out, and any read still in flight — and a part is not a page:
 *   it may have nothing on show, and a person may have opened it in the
 *   same instant. So the guard only marks the failed answer
 *   (`ReadFailed.timed`) and the part decides —
 *   {@link FAILED_ANSWER_READERS}: every file under `app/` that tells a
 *   failed answer from content, found with the parser, and what it does
 *   with a marked one. `silent`: over content it says nothing and keeps the
 *   content, and over a failure already said it draws nothing anew
 *   (`heardReadFailure`), proven by the named case of its own interaction
 *   test, which hands it the clock's pass; `never-tells`: it says nothing
 *   of any failed re-read; or `pending`, named after the issue that owns
 *   it (none today). A reader with no row, a row with no reader, a `silent` row that no
 *   longer takes the rule, and a proof that is gone are all red.
 *
 *   What that table cannot see: a reader that reaches the guard's test
 *   through a path alias, a dynamic `import()`, a wrapper in a
 *   `*.test-helper` file or a field name held in a variable; one that tells
 *   content by a field of the content instead (`"hits" in data`); a file
 *   that imports the rule and does not apply it — its proof case goes red,
 *   the table does not; the other cases of a proof file; a field name
 *   reached by `Reflect.get`, by the keys of the answer or by a computed
 *   string; and a proof case that is skipped from outside (`describe.skip`)
 *   or holds its pass where it never runs.
 *
 *   What this table cannot see: a clock built from `setTimeout` or from a
 *   helper in another file, a clock in one file driving a `revalidate` held
 *   in another, a hook reached through an import that is not a relative
 *   path or through a dynamic `import()`, and a `clientLoader` that keeps
 *   its page only for some requests.
 */

type Posture =
  /**
   * The module exports `clientLoader` (`guardRead`) and the part that reads
   * it handles a failed read itself. `carriedAs: "POST"` marks the read a
   * fetcher submits with a body — its seats are the module's `action` and
   * `clientAction` (`guardPostedRead`).
   */
  | { posture: "guarded"; carriedAs?: "POST" }
  /** A failed read here still replaces the page: the issue that owns it, by key and title. */
  | { posture: "pending"; issue: `#${number}`; title: string; carriedAs?: "POST" };

const guarded: Posture = { posture: "guarded" };
const guardedPost: Posture = { posture: "guarded", carriedAs: "POST" };

/** No read is pending today; the posture stays for the next one, and this row plants it for the judge's own tests. */
const PLANTED_PENDING = {
  posture: "pending",
  issue: "#1",
  title: "a failed read of this part still replaces the page it is drawn in",
} as const satisfies Posture;
export const READ_POSTURE: Record<string, Posture> = {
  // --- guarded: the suggestion fields (`TermCombobox` says the failed read in its list) ---
  "api-certifications.tsx": guarded,
  "api-companies.tsx": guarded,
  "api-job-skills.tsx": guarded,
  "api-occupations.tsx": guarded,
  "api-organizations.tsx": guarded,
  "api-skills.tsx": guarded,

  // --- guarded: the job switcher (the open dialog says the failed read where its list goes) ---
  "api-job-switcher.tsx": guarded,

  // --- guarded: the two settings modals' tabs (`SettingsTabRead` says the failed read in the tab) ---
  "api-settings-account.tsx": guarded,
  "api-settings-ai.tsx": guarded,
  "api-settings-connections.tsx": guarded,
  "api-settings-data.tsx": guarded,
  "api-settings-drafting.tsx": guarded,
  "api-settings-notifications.tsx": guarded,
  "api-settings-security.tsx": guarded,
  "api-org-settings-account.tsx": guarded,
  "api-org-settings-ai.tsx": guarded,
  "api-org-settings-connections.tsx": guarded,
  "api-org-settings-data.tsx": guarded,
  "api-org-settings-notifications.tsx": guarded,
  "api-org-settings-security.tsx": guarded,

  // --- guarded, the panel's read only: the pages the list panel reads (the kernel says the failed read in the panel's body) ---
  "candidate-detail.tsx": guarded,
  "decision-detail.tsx": guarded,
  "search-job.tsx": guarded,

  // --- guarded: what a decision card's panel or picker shows (each says the failed read where its content goes, and keeps what it showed) ---
  "candidate-proposal-options.tsx": guarded,
  "message-thread-window.tsx": guarded,
  "org-calendar-window.tsx": guarded,

  // --- guarded: the job reference (the open panel says the failed read where the brief goes; a read nobody opened it for, and a re-read of content that arrived, fail in silence) ---
  "job-reference.tsx": guarded,

  // --- guarded: the evaluation page's detail panel (the open panel says the failed read where the content goes, under its title, and over the content when the re-read behind a résumé ask fails; closed, it holds no read) ---
  "evaluation-request-candidate.tsx": guarded,

  // --- guarded: the brief editor's two reads (the count card says the failed read where the number goes; the occupation candidates' row is simply absent) ---
  "candidates-count.tsx": guarded,
  "api-occupation-suggestions.tsx": guarded,

  // --- guarded: the external events laid over the two availability calendars (the status seat says a week that could not be read, with the hand that reads it again; a re-read of events that arrived fails in silence) ---
  "api-availability-busy.tsx": guarded,
  "api-org-availability-busy.tsx": guarded,

  // --- guarded: whether a proposed slot is outside what the candidate registered (the note's place under the fields says a word that could not be checked; a re-read of a word that arrived fails in silence) ---
  "org-slot-fit.tsx": guarded,

  // --- guarded, carried as a POST: the conditions page's recount of jobs (the page keeps the last count that arrived and says nothing) ---
  "api-job-frame-count.tsx": guardedPost,
};

const SUGGESTIONS = [
  "api-certifications.tsx",
  "api-companies.tsx",
  "api-job-skills.tsx",
  "api-occupations.tsx",
  "api-organizations.tsx",
  "api-skills.tsx",
];
const CANDIDATE_SETTINGS = [
  "api-settings-account.tsx",
  "api-settings-ai.tsx",
  "api-settings-connections.tsx",
  "api-settings-data.tsx",
  "api-settings-drafting.tsx",
  "api-settings-notifications.tsx",
  "api-settings-security.tsx",
];
const STAFF_SETTINGS = [
  "api-org-settings-account.tsx",
  "api-org-settings-ai.tsx",
  "api-org-settings-connections.tsx",
  "api-org-settings-data.tsx",
  "api-org-settings-notifications.tsx",
  "api-org-settings-security.tsx",
];
/** The list panel reads the page its row opens: a candidate, a decision, or (a candidate's match) the job page. */
const LIST_PANEL = ["candidate-detail.tsx", "decision-detail.tsx", "search-job.tsx"];

/**
 * The guarded routes that are pages too. Their `clientLoader` guards only the
 * read a hosting panel marks (`isPanelRead`): moving to the page, and the
 * page's own re-reads, still fail into the boundary.
 */
export const PANEL_READ_ONLY: readonly string[] = LIST_PANEL;

/**
 * One file's row: how many times it names a `.load`, and the route modules
 * those reads go to. A file whose `.load` is no fetcher's carries no route
 * and says what it is instead.
 */
type Reader = { refs: number; reads: readonly string[]; notARead?: string };

/** Every file under `app/` that names a `.load`. */
export const READERS: Record<string, Reader> = {
  "components/ui/term-combobox.tsx": { refs: 1, reads: SUGGESTIONS },
  "components/shell/job-switcher.tsx": { refs: 1, reads: ["api-job-switcher.tsx"] },
  "components/settings/settings-modal-shell.tsx": {
    refs: 1,
    reads: [...CANDIDATE_SETTINGS, ...STAFF_SETTINGS],
  },
  // The phone card rides the account tab's wire in both realms.
  "components/settings/phone-settings.tsx": {
    refs: 1,
    reads: ["api-settings-account.tsx", "api-org-settings-account.tsx"],
  },
  "components/settings/security-settings.tsx": { refs: 1, reads: ["api-settings-security.tsx"] },
  "components/settings/staff-security-settings.tsx": {
    refs: 1,
    reads: ["api-org-settings-security.tsx"],
  },
  "components/list-detail-panel.tsx": { refs: 3, reads: LIST_PANEL },
  "components/job-reference-panel.tsx": { refs: 1, reads: ["job-reference.tsx"] },
  "components/evaluation-candidate-panel.tsx": {
    refs: 1,
    reads: ["evaluation-request-candidate.tsx"],
  },
  "components/decision-chat-panel.tsx": { refs: 1, reads: ["message-thread-window.tsx"] },
  "components/decision-calendar-panel.tsx": { refs: 1, reads: ["org-calendar-window.tsx"] },
  "components/employer-decision-card.tsx": {
    refs: 1,
    reads: ["candidate-proposal-options.tsx"],
  },
  "components/slot-proposal-overlap.tsx": { refs: 1, reads: ["org-slot-fit.tsx"] },
  // The brief editor hands each fetcher's `load` to a ref (two names per read) and calls the ref.
  "components/job-posting-editor.tsx": {
    refs: 4,
    reads: ["candidates-count.tsx", "api-occupation-suggestions.tsx"],
  },
  "components/fragment-point.tsx": {
    refs: 1,
    reads: [],
    notARead: "a fragment point's own `load` flag (whether its data comes from the page's loader)",
  },
  // The two availability calendars hold their external events' read the same way.
  "lib/use-calendar-busy-read.ts": {
    refs: 1,
    reads: ["api-availability-busy.tsx", "api-org-availability-busy.tsx"],
  },
};

/** The read a fetcher submits with a body — no `.load(` to count, so it is named. */
export const POST_READERS: Record<string, readonly string[]> = {
  "routes/conditions.tsx": ["api-job-frame-count.tsx"],
};

function parse(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
}

/**
 * How many times the source names a `load` member — `x.load`, `x["load"]`,
 * `const { load } = x` — called on the spot or not: a fetcher's `load` kept
 * in a ref and called through it is the same read. The walk's whole
 * instrument; a `load` that is no fetcher's is a row that says so.
 */
export function loadReferences(file: string, source: string): number {
  let refs = 0;
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && node.name.text === "load") refs += 1;
    else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "load"
    ) {
      refs += 1;
    } else if (
      ts.isBindingElement(node) &&
      ts.isObjectBindingPattern(node.parent) &&
      (node.propertyName ?? node.name).getText() === "load"
    ) {
      refs += 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file, source));
  return refs;
}

/** The names a module exports — declarations and `export { a as b }` lists alike. */
function exportedNames(file: string, source: string): Set<string> {
  const names = new Set<string>();
  for (const statement of parse(file, source).statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause !== undefined && ts.isNamedExports(statement.exportClause)) {
        for (const element of statement.exportClause.elements) names.add(element.name.text);
      }
      continue;
    }
    const exported =
      ts.canHaveModifiers(statement) &&
      ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true;
    if (!exported) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      names.add(statement.name.text);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
      }
    }
  }
  return names;
}

/** What a route module's source says about its read seats. */
export function readSeats(
  file: string,
  source: string,
): { loader: boolean; action: boolean; clientLoader: boolean; clientAction: boolean } {
  const names = exportedNames(file, source);
  return {
    loader: names.has("loader"),
    action: names.has("action"),
    clientLoader: names.has("clientLoader"),
    clientAction: names.has("clientAction"),
  };
}

/** The spelling of a `clientAction` that guards a read carried as a POST. */
const POSTED_READ_GUARD = "guardPostedRead(serverAction)";

/**
 * The verdicts for one route module against its ledger entry (or none).
 * Empty = consistent. Pure, so the planted cases below can run it.
 */
export function judge(file: string, source: string, entry: Posture | undefined): string[] {
  const seats = readSeats(file, source);
  const guardsPostedRead = source.includes("guardPostedRead(");
  const problems: string[] = [];
  const keepsTimed = namesTimedSeat(source);
  if (entry === undefined) {
    // A page kept through its own timed re-read is the third table's (`judgeTimedKeepers`).
    if (seats.clientLoader && !keepsTimed) {
      problems.push(`${file} exports a clientLoader but has no row — add it to READ_POSTURE`);
    }
    if (guardsPostedRead) {
      problems.push(
        `${file} guards a read carried as a POST but has no row — add it to READ_POSTURE`,
      );
    }
    return problems;
  }
  if (keepsTimed) {
    problems.push(
      `${file} keeps its page through a timed re-read and also has a row — one clientLoader cannot answer both ways`,
    );
  }
  const carriedAsPost = entry.carriedAs === "POST";
  if (carriedAsPost ? !seats.action : !seats.loader) {
    problems.push(
      `${file} is in the ledger but exports no ${carriedAsPost ? "action" : "loader"} to read`,
    );
  }
  if (carriedAsPost) return [...problems, ...judgePostedRead(file, source, entry)];
  if (guardsPostedRead) {
    problems.push(`${file} guards a read carried as a POST but its row is not carriedAs POST`);
  }
  if (entry.posture === "guarded" && !seats.clientLoader) {
    problems.push(`${file} is guarded but exports no clientLoader`);
  }
  if (entry.posture === "guarded" && !source.includes("guardRead(serverLoader)")) {
    problems.push(`${file} is guarded but its clientLoader does not go through guardRead`);
  }
  const panelReadOnly = PANEL_READ_ONLY.includes(file);
  if (entry.posture === "guarded" && panelReadOnly !== source.includes("isPanelRead(request)")) {
    problems.push(
      panelReadOnly
        ? `${file} is a page a panel reads but its clientLoader does not single out the panel's read`
        : `${file} singles out a panel's read but is not in PANEL_READ_ONLY`,
    );
  }
  if (entry.posture === "pending" && seats.clientLoader) {
    problems.push(`${file} exports a clientLoader but is registered pending — flip it to guarded`);
  }
  return [...problems, ...judgePendingOwner(file, entry)];
}

/** A pending row names the issue that owns it, by key and title. */
function judgePendingOwner(file: string, entry: Posture): string[] {
  const problems: string[] = [];
  if (entry.posture === "pending" && !/^#[1-9]\d*$/.test(entry.issue)) {
    problems.push(`${file} is pending without the key of the issue that owns it`);
  }
  if (entry.posture === "pending" && entry.title.length <= 10) {
    problems.push(`${file} is pending without the title of the issue that owns it`);
  }
  return problems;
}

/** The read carried as a POST: its seat is the `clientAction`, through `guardPostedRead`. */
function judgePostedRead(file: string, source: string, entry: Posture): string[] {
  const seats = readSeats(file, source);
  const problems: string[] = [];
  // A `clientLoader` here would guard nothing that is read.
  if (seats.clientLoader) problems.push(`${file} is read as a POST but exports a clientLoader`);
  if (entry.posture === "guarded" && !seats.clientAction) {
    problems.push(`${file} is guarded but exports no clientAction`);
  }
  if (entry.posture === "guarded" && !source.includes(POSTED_READ_GUARD)) {
    problems.push(`${file} is guarded but its clientAction does not go through guardPostedRead`);
  }
  if (entry.posture === "pending" && (seats.clientAction || source.includes("guardPostedRead("))) {
    problems.push(`${file} exports a clientAction but is registered pending — flip it to guarded`);
  }
  return [...problems, ...judgePendingOwner(file, entry)];
}

/** The verdicts for the reader table against what the walk counted. Empty = consistent. */
export function judgeReaders(
  counted: Record<string, number>,
  readers: Record<string, Reader>,
): string[] {
  const problems: string[] = [];
  for (const [file, refs] of Object.entries(counted)) {
    const row = readers[file];
    if (row === undefined) {
      problems.push(`${file} names .load ${refs} time(s) but has no row — add it to READERS`);
    } else if (row.refs !== refs) {
      problems.push(`${file} names .load ${refs} time(s), the ledger says ${row.refs}`);
    }
  }
  for (const [file, row] of Object.entries(readers)) {
    if (counted[file] === undefined) problems.push(`${file} is in READERS but names no .load`);
    if (row.reads.length === 0 && (row.notARead ?? "").length <= 10) {
      problems.push(`${file} reads no route and does not say what its .load is`);
    }
    if (row.reads.length > 0 && row.notARead !== undefined) {
      problems.push(`${file} reads routes and also says its .load is not a read`);
    }
  }
  return problems;
}

/** A file that re-reads its page on a clock: kept through a failed re-read, or owned by an issue. */
type TimedPosture =
  | { posture: "kept" }
  | { posture: "pending"; issue: `#${number}`; title: string };

/** Every file under `app/` that sets an interval and holds the router's `revalidate`. No clock is pending today; the posture stays for the next one. */
export const TIMED_REREADERS: Record<string, TimedPosture> = {
  // The match cards' 15-second poll (`useVisibleRefresh`).
  "lib/vanishing.ts": { posture: "kept" },
  // The 5-second poll of a page while a source it was handed is processing (`useImportPoll`).
  "lib/import-poll.ts": { posture: "kept" },
};

/** The hook a page mounts to be re-read by each `kept` clock, and the file it lives in. */
const KEPT_POLLS = [
  { hook: "useVisibleRefresh", file: "lib/vanishing.ts" },
  { hook: "useImportPoll", file: "lib/import-poll.ts" },
] as const;

/** The spellings a clock's source raises its pass under: the ack-refresh latch, and the timed re-read's mark. */
const POLL_LATCH = 'armDecisionAckRevalidation("poll")';
const TIMED_MARK = "beginTimedReread(";

/**
 * The spelling that takes a `clientLoader` out of the read table: it answers
 * a lost read with the route's own data and never with `ReadFailed`. Whether
 * a module that names it really keeps its page is not read off the source —
 * the third table runs it.
 */
const TIMED_SEAT = "keepThroughTimedReread(";

export function namesTimedSeat(source: string): boolean {
  return source.includes(TIMED_SEAT);
}

/**
 * Whether the file re-reads its page on a clock: it sets an interval, and it
 * holds the router's `revalidate` — the hook that hands it out, the member
 * read off a revalidator, or the name destructured from one. Either half
 * counts called on the spot or handed on under another name, and the
 * interval reached through `window` or `globalThis`, dotted or by key. Read
 * at the file's level, not the
 * callback's: the match cards' beat reaches `revalidate` through a hand kept
 * in module state.
 */
export function isTimedRereader(file: string, source: string): boolean {
  let setsInterval = false;
  let holdsRevalidate = false;
  /** A name being declared here — a variable, a parameter, a function, a key — is no use of the global. */
  const isDeclaredName = (node: ts.Identifier): boolean => {
    const parent = node.parent;
    return (
      ((ts.isVariableDeclaration(parent) ||
        ts.isParameter(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isBindingElement(parent) ||
        ts.isPropertyAssignment(parent)) &&
        parent.name === node) ||
      ts.isImportSpecifier(parent)
    );
  };
  const visit = (node: ts.Node): void => {
    // `setInterval(…)`, `window.setInterval(…)`, `const every = setInterval`, `window["setInterval"]`.
    if (ts.isIdentifier(node) && node.text === "setInterval" && !isDeclaredName(node)) {
      setsInterval = true;
    }
    if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "setInterval"
    ) {
      setsInterval = true;
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const called = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee)
          ? callee.name.text
          : "";
      if (called === "useRevalidator" || called === "revalidate") holdsRevalidate = true;
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === "revalidate") {
      holdsRevalidate = true;
    }
    if (
      ts.isBindingElement(node) &&
      ts.isObjectBindingPattern(node.parent) &&
      (node.propertyName ?? node.name).getText() === "revalidate"
    ) {
      holdsRevalidate = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file, source));
  return setsInterval && holdsRevalidate;
}

/** The verdicts for the timed table against what the walk found. Empty = consistent. */
export function judgeTimedRereaders(
  found: readonly string[],
  ledger: Record<string, TimedPosture>,
): string[] {
  const problems: string[] = [];
  for (const file of found) {
    if (ledger[file] === undefined) {
      problems.push(
        `${file} re-reads its page on a clock but has no row — add it to TIMED_REREADERS`,
      );
    }
  }
  for (const [file, entry] of Object.entries(ledger)) {
    if (!found.includes(file)) {
      problems.push(`${file} is in TIMED_REREADERS but re-reads nothing on a clock`);
    }
    if (entry.posture === "pending" && !/^#[1-9]\d*$/.test(entry.issue)) {
      problems.push(`${file} is pending without the key of the issue that owns it`);
    }
    if (entry.posture === "pending" && entry.title.length <= 10) {
      problems.push(`${file} is pending without the title of the issue that owns it`);
    }
  }
  return problems;
}

/** What running one module's `clientLoader` found: the ids the route table mounts it under, and the ids it kept its page under. */
export interface KeeperRun {
  ids: readonly string[];
  kept: readonly string[];
}

/**
 * The verdicts for the modules a kept timed re-read reaches against what
 * running every `clientLoader` found. A reached module keeps its page under
 * every id it is mounted as; a module no kept re-read reaches keeps none.
 */
export function judgeTimedKeepers(
  reached: readonly string[],
  runs: Record<string, KeeperRun>,
): string[] {
  const problems: string[] = [];
  for (const file of reached) {
    const run = runs[file];
    if (run === undefined || run.kept.length === 0) {
      problems.push(
        `${file} is read by a kept timed re-read but its clientLoader does not answer a lost one from the router's data`,
      );
      continue;
    }
    const missed = run.ids.filter((id) => !run.kept.includes(id));
    if (missed.length > 0) {
      problems.push(
        `${file} keeps its page as ${run.kept.join(", ")} but the route table also mounts it as ${missed.join(", ")}`,
      );
    }
  }
  for (const [file, run] of Object.entries(runs)) {
    if (run.kept.length > 0 && !reached.includes(file)) {
      problems.push(`${file} keeps a page no kept timed re-read reaches`);
    }
  }
  return problems;
}

/** What a part that reads a failed answer does with one the clock's pass marked. */
type TimedStance =
  /** Takes the rule (`heardReadFailure`); `proof` is the case that hands it a clock's pass. */
  | { timed: "silent"; proof: { file: string; title: string } }
  /** Says nothing of any re-read that fails over what it shows, the clock's included. */
  | { timed: "never-tells"; why: string }
  /** Still tells a marked failure like any other: the issue that owns it, by key and title. */
  | { timed: "pending"; issue: `#${number}`; title: string };

/** Every file under `app/` that tells a failed read's answer from content. */
export const FAILED_ANSWER_READERS: Record<string, TimedStance> = {
  // The decision cards' picker and stacked panels, and every other vessel that keeps a resident read.
  "lib/use-kept-read.ts": {
    timed: "silent",
    proof: {
      file: "components/employer-decision-card.read-failed.interaction.test.tsx",
      title:
        "silently preserves rows and checkbox elements on failed polls and updates them on success",
    },
  },
  "components/list-detail-panel.tsx": {
    timed: "silent",
    proof: {
      file: "components/list-detail-panel.read-failed.interaction.test.tsx",
      title: "silently preserves visible content and draft input until the next successful poll",
    },
  },
  // Rows on show were always kept without a word; the rule is taken for the Banner over no rows.
  "components/shell/job-switcher.tsx": {
    timed: "silent",
    proof: {
      file: "components/shell/job-switcher.read-failed.interaction.test.tsx",
      title: "preserves the banner on failed polls and restores rows automatically on success",
    },
  },
  "routes/conditions.tsx": {
    timed: "never-tells",
    why: "a recount that never arrived leaves the last count and says nothing",
  },
  // Every tab's seat, the hidden ones among them.
  "components/settings/settings-modal-shell.tsx": {
    timed: "silent",
    proof: {
      file: "components/settings/settings-read.interaction.test.tsx",
      title:
        "silently preserves visible tab content and draft input on failed polls and updates on success",
    },
  },
  // The fit count keeps its number; the title's occupation suggestions never told.
  "components/job-posting-editor.tsx": {
    timed: "silent",
    proof: {
      file: "components/job-posting-editor.read-failed.interaction.test.tsx",
      title:
        "silently preserves count and criteria on failed polls until the next successful update",
    },
  },
  "components/ui/term-combobox.tsx": {
    timed: "silent",
    proof: {
      file: "components/ui/term-combobox.read-failed.interaction.test.tsx",
      title:
        "keeps matches without a visible or spoken error when a timer restarts a pending repeat query that fails, then updates on retyping",
    },
  },
};

/** The guard's own home and the rule's: they define the answer, they are no part reading one. */
const FAILED_ANSWER_HOMES = ["lib/transport-failure.ts", "lib/timed-read-failure.ts"];
const FAILED_ANSWER_TESTS = ["isReadFailed", "isTimedReadFailed"];
const TIMED_RULE = ["heardReadFailure", "useHeardReadFailure"];
const TIMED_PASS = "timedPass";
const FAILED_ANSWER_FIELD = "readFailed";

/** The names `file` draws as values from the module at `home`, by a relative import. */
function drawnFrom(file: string, source: string, home: string): string[] {
  return relativeImports(file, source).flatMap(({ specifier, names }) =>
    resolveRelative(file, specifier, { [home]: true }) === home ? names : [],
  );
}

/**
 * Whether a source tells a failed answer from content: it draws one of the
 * guard's tests as a value, or reads the answer's own field.
 */
export function readsFailedAnswer(file: string, source: string): boolean {
  if (FAILED_ANSWER_HOMES.includes(file)) return false;
  const drawn = drawnFrom(file, source, "lib/transport-failure.ts");
  if (drawn.includes("*") || FAILED_ANSWER_TESTS.some((name) => drawn.includes(name))) return true;
  let found = false;
  const isField = (node: ts.Node | undefined): boolean =>
    node !== undefined &&
    (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
    node.text === FAILED_ANSWER_FIELD;
  const visit = (node: ts.Node): void => {
    // answer.readFailed, answer["readFailed"], "readFailed" in answer, const { readFailed } = answer,
    // Object.hasOwn(answer, "readFailed") / Reflect.has / hasOwnProperty.
    if (ts.isPropertyAccessExpression(node) && node.name.text === FAILED_ANSWER_FIELD) found = true;
    if (ts.isElementAccessExpression(node) && isField(node.argumentExpression)) found = true;
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.InKeyword &&
      isField(node.left)
    ) {
      found = true;
    }
    if (
      ts.isBindingElement(node) &&
      ts.isObjectBindingPattern(node.parent) &&
      ((node.propertyName ?? node.name) as ts.Node).getText() === FAILED_ANSWER_FIELD
    ) {
      found = true;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ["hasOwn", "has", "hasOwnProperty"].includes(node.expression.name.text) &&
      node.arguments.some(isField)
    ) {
      found = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file, source));
  return found;
}

/**
 * Whether a test source has a case of exactly `title` — an `it(...)` call,
 * not a mention — whose own body calls the clock's pass.
 */
export function caseRunsTimedPass(file: string, source: string, title: string): boolean {
  let runs = false;
  const calls = (body: ts.Node): boolean => {
    let found = false;
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === TIMED_PASS
      ) {
        found = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(body);
    return found;
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "it"
    ) {
      const [name, body] = node.arguments;
      if (
        name !== undefined &&
        body !== undefined &&
        (ts.isStringLiteral(name) || ts.isNoSubstitutionTemplateLiteral(name)) &&
        name.text === title &&
        calls(body)
      ) {
        runs = true;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file, source));
  return runs;
}

/** Whether a source takes the rule for a marked failure. */
export function takesTimedRule(file: string, source: string): boolean {
  const drawn = drawnFrom(file, source, "lib/timed-read-failure.ts");
  return drawn.includes("*") || TIMED_RULE.some((name) => drawn.includes(name));
}

/**
 * The verdicts for the files that read a failed answer (`found`: file →
 * whether it takes the rule) against the ledger, with `sourceOf` for the
 * proofs.
 */
export function judgeFailedAnswerReaders(
  found: Record<string, boolean>,
  ledger: Record<string, TimedStance>,
  sourceOf: (file: string) => string | undefined,
): string[] {
  const problems: string[] = [];
  for (const [file, takesRule] of Object.entries(found)) {
    const entry = ledger[file];
    if (entry === undefined) {
      problems.push(
        `${file} tells a failed read from content but has no row — add it to FAILED_ANSWER_READERS`,
      );
      continue;
    }
    if (entry.timed === "silent" && !takesRule) {
      problems.push(
        `${file} is silent in the ledger but does not take the rule (heardReadFailure)`,
      );
    }
    if (entry.timed !== "silent" && takesRule) {
      problems.push(`${file} takes the rule (heardReadFailure) but its row says ${entry.timed}`);
    }
    if (entry.timed === "silent") {
      const proof = sourceOf(entry.proof.file);
      if (proof === undefined) {
        problems.push(`${file}: its proof ${entry.proof.file} is not on disk`);
      } else if (!caseRunsTimedPass(entry.proof.file, proof, entry.proof.title)) {
        problems.push(
          `${file}: ${entry.proof.file} has no case of that title that runs a clock's pass`,
        );
      }
    }
    if (
      entry.timed === "pending" &&
      (!/^#[1-9]\d*$/.test(entry.issue) || entry.title.trim() === "")
    ) {
      problems.push(`${file} is pending without an issue key and its title`);
    }
    if (entry.timed === "never-tells" && entry.why.trim() === "") {
      problems.push(`${file} never tells and does not say why`);
    }
  }
  for (const file of Object.keys(ledger)) {
    if (found[file] === undefined) {
      problems.push(`${file} is in FAILED_ANSWER_READERS but tells no failed read from content`);
    }
  }
  return problems;
}

/** One entry of the route table, as `@react-router/dev/routes` builds it. */
interface TableEntry {
  file: string;
  id?: string;
  path?: string;
  index?: boolean;
  children?: TableEntry[];
}

/** The root module: above every page of the table, and in none of its entries. */
const ROOT = { file: "root.tsx", id: "root" } as const;

/** Every page of the table (an entry with a path or an index), with the modules from the root down. */
export function pagesOf(
  entries: readonly TableEntry[],
  above: readonly string[] = [ROOT.file],
  prefix = "",
): { url: string; branch: string[] }[] {
  return entries.flatMap((entry) => {
    const branch = [...above, entry.file];
    const url = entry.path === undefined ? prefix : `${prefix}/${entry.path}`;
    const below = pagesOf(entry.children ?? [], branch, url);
    const isPage = entry.index === true || entry.path !== undefined;
    return isPage ? [{ url: url === "" ? "/" : url, branch }, ...below] : below;
  });
}

/** The ids the table mounts each module under — its own `id`, or the file without its extension. */
export function routeIdsOf(entries: readonly TableEntry[]): Record<string, string[]> {
  const ids: Record<string, string[]> = { [ROOT.file]: [ROOT.id] };
  const visit = (entry: TableEntry): void => {
    const mounted = ids[entry.file] ?? [];
    mounted.push(entry.id ?? entry.file.replace(/\.tsx?$/, ""));
    ids[entry.file] = mounted;
    for (const child of entry.children ?? []) visit(child);
  };
  for (const entry of entries) visit(entry);
  return ids;
}

/**
 * What a source draws from relative paths — by an import, or by a re-export
 * that passes it on: every specifier a value comes through, and the names it
 * takes by — the name the other module exports it under, whatever it is
 * called here; `*` for a namespace or an `export *`. A type-only one draws
 * nothing and is left out.
 */
export function relativeImports(
  file: string,
  source: string,
): { specifier: string; names: string[] }[] {
  return parse(file, source).statements.flatMap((statement) => {
    if (
      !(ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) ||
      statement.moduleSpecifier === undefined ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !statement.moduleSpecifier.text.startsWith(".")
    ) {
      return [];
    }
    const specifier = statement.moduleSpecifier.text;
    const names: string[] = [];
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly) return [];
      const clause = statement.exportClause;
      if (clause === undefined || ts.isNamespaceExport(clause)) names.push("*");
      else {
        for (const element of clause.elements) {
          if (!element.isTypeOnly) names.push((element.propertyName ?? element.name).text);
        }
      }
      return names.length > 0 ? [{ specifier, names }] : [];
    }
    const clause = statement.importClause;
    if (clause === undefined) return [{ specifier, names: [] }];
    if (clause.isTypeOnly) return [];
    if (clause.name !== undefined) names.push("default");
    const bindings = clause.namedBindings;
    if (bindings !== undefined && ts.isNamespaceImport(bindings)) names.push("*");
    if (bindings !== undefined && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (!element.isTypeOnly) names.push((element.propertyName ?? element.name).text);
      }
    }
    return names.length > 0 ? [{ specifier, names }] : [];
  });
}

/** The file under `app/` a relative specifier in `file` names, among `files` — with or without its extension, or a folder's index. */
export function resolveRelative(
  file: string,
  specifier: string,
  files: Record<string, unknown>,
): string | undefined {
  const base = join(dirname(file), specifier).split("\\").join("/");
  return [base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`].find(
    (candidate) => files[candidate] !== undefined,
  );
}

/**
 * The names a file exports that mount the clock: `hook` itself, and every
 * top-level function of the file whose body calls one of them — a hook
 * wrapped in another hook of the same file is the same clock.
 */
export function clockNames(file: string, source: string, hook: string): Set<string> {
  const functions = parse(file, source).statements.flatMap((statement) => {
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      return [{ name: statement.name.text, body: statement as ts.Node }];
    }
    if (ts.isVariableStatement(statement)) {
      return statement.declarationList.declarations.flatMap((declaration) =>
        ts.isIdentifier(declaration.name) && declaration.initializer !== undefined
          ? [{ name: declaration.name.text, body: declaration.initializer as ts.Node }]
          : [],
      );
    }
    return [];
  });
  const names = new Set([hook]);
  const calls = (body: ts.Node): boolean => {
    let found = false;
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && names.has(node.text) && node.parent !== body) found = true;
      ts.forEachChild(node, visit);
    };
    ts.forEachChild(body, visit);
    return found;
  };
  for (let grew = true; grew; ) {
    grew = false;
    for (const { name, body } of functions) {
      if (!names.has(name) && calls(body)) {
        names.add(name);
        grew = true;
      }
    }
  }
  return names;
}

/**
 * Every file each file draws a value from, however far down: the closure of
 * the relative imports over `files` (path → source).
 */
export function importClosures(files: Record<string, string>): (file: string) => Set<string> {
  const direct = new Map<string, string[]>();
  for (const [file, source] of Object.entries(files)) {
    direct.set(
      file,
      relativeImports(file, source).flatMap(({ specifier }) => {
        const resolved = resolveRelative(file, specifier, files);
        return resolved === undefined ? [] : [resolved];
      }),
    );
  }
  const closures = new Map<string, Set<string>>();
  return (file) => {
    const known = closures.get(file);
    if (known !== undefined) return known;
    const seen = new Set<string>();
    const queue = [file];
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      for (const imported of direct.get(next) ?? []) {
        if (!seen.has(imported)) {
          seen.add(imported);
          queue.push(imported);
        }
      }
    }
    closures.set(file, seen);
    return seen;
  };
}

const appDir = dirname(fileURLToPath(import.meta.url));
const routesDir = join(appDir, "routes");

const isSource = (name: string) => /\.tsx?$/.test(name) && !/\.test\./.test(name);

function sourcesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "+types" ? [] : sourcesUnder(path);
    return isSource(entry.name) ? [path] : [];
  });
}

/** Every `.ts` / `.tsx` under `dir`, the tests among them. */
function readdirSyncDeep(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "+types" ? [] : readdirSyncDeep(path);
    return /\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

function routeModulesOnDisk(): string[] {
  return readdirSync(routesDir).filter(isSource).sort();
}

describe("read→transport coverage: the parts that read another route", () => {
  const counted: Record<string, number> = {};
  for (const path of sourcesUnder(appDir)) {
    const refs = loadReferences(path, readFileSync(path, "utf8"));
    if (refs > 0) counted[relative(appDir, path).split("\\").join("/")] = refs;
  }

  it("the walk reads the whole app: every route module on disk was parsed", () => {
    const walked = sourcesUnder(appDir).map((path) => relative(appDir, path));
    for (const file of routeModulesOnDisk()) expect(walked).toContain(join("routes", file));
    expect(walked.length).toBeGreaterThan(routeModulesOnDisk().length);
  });

  it("every file that names a .load is in the ledger with its count, and every row still names one", () => {
    expect(judgeReaders(counted, READERS)).toEqual([]);
    // Fifteen files read another route today; one more names a `load` that is no read.
    expect(Object.values(READERS).filter((row) => row.reads.length > 0)).toHaveLength(15);
  });

  it("the routes the readers name are exactly the ledger's routes", () => {
    const named = new Set([
      ...Object.values(READERS).flatMap((row) => row.reads),
      ...Object.values(POST_READERS).flat(),
    ]);
    expect([...named].sort()).toEqual(Object.keys(READ_POSTURE).sort());
  });

  it("the POST read's reader still submits to the route the ledger names", () => {
    for (const [file, reads] of Object.entries(POST_READERS)) {
      const source = readFileSync(join(appDir, file), "utf8");
      for (const route of reads) {
        expect(READ_POSTURE[route], route).toMatchObject({ carriedAs: "POST" });
        expect(source, file).toContain(
          `"/${route.replace(/\.tsx$/, "").replace(/^api-/, "api/")}"`,
        );
      }
    }
  });
});

describe("read→transport coverage: the routes that are read", () => {
  const onDisk = routeModulesOnDisk();

  it("the route modules with a clientLoader are exactly the guarded rows a GET reads", () => {
    // A page kept through its own timed re-read has a `clientLoader` and no row here: the third table's.
    const withClientLoader = onDisk.filter((file) => {
      const source = readFileSync(join(routesDir, file), "utf8");
      return readSeats(file, source).clientLoader && !namesTimedSeat(source);
    });
    const guardedRows = Object.entries(READ_POSTURE)
      .filter(([, posture]) => posture.posture === "guarded" && posture.carriedAs !== "POST")
      .map(([file]) => file)
      .sort();
    expect(withClientLoader).toEqual(guardedRows);
    expect(guardedRows.length).toBeGreaterThanOrEqual(20);
  });

  it("the route modules that guard a read carried as a POST are exactly the guarded POST rows", () => {
    const guarding = onDisk.filter((file) =>
      readFileSync(join(routesDir, file), "utf8").includes("guardPostedRead("),
    );
    const guardedPostRows = Object.entries(READ_POSTURE)
      .filter(([, posture]) => posture.posture === "guarded" && posture.carriedAs === "POST")
      .map(([file]) => file)
      .sort();
    expect(guarding).toEqual(guardedPostRows);
    expect(guardedPostRows).toEqual(Object.values(POST_READERS).flat().sort());
    expect(guardedPostRows.length).toBeGreaterThan(0);
  });

  it("every ledger key is a route module on disk", () => {
    for (const file of Object.keys(READ_POSTURE)) expect(onDisk, file).toContain(file);
  });

  for (const file of onDisk) {
    it(`${file} matches its registered read posture`, () => {
      const source = readFileSync(join(routesDir, file), "utf8");
      expect(judge(file, source, READ_POSTURE[file])).toEqual([]);
    });
  }
});

/** The route module a `searchPath` names: `/api/skills` is `api-skills.tsx`. */
const suggestionRouteOf = (searchPath: string) => `${searchPath.slice(1).replace("/", "-")}.tsx`;

/**
 * Every `searchPath` a file hands a typed field: the attribute's string
 * (bare or in braces), a prop's default, or a local of that name. A value
 * passed on under its own name is read where it was given; any other
 * expression is named as itself, so it matches no route.
 *
 * What this cannot see: a path handed over inside a spread object or taken
 * out of one by destructuring, one given to `createElement`, and a part
 * that reads suggestions through a `fetcher.load` of its own.
 */
function searchPathsNamed(file: string, source: string): string[] {
  const named: string[] = [];
  const isText = (node: ts.Node): node is ts.StringLiteral | ts.NoSubstitutionTemplateLiteral =>
    ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node);
  const visit = (node: ts.Node): void => {
    if (
      (ts.isJsxAttribute(node) || ts.isBindingElement(node) || ts.isVariableDeclaration(node)) &&
      ts.isIdentifier(node.name) &&
      node.name.text === "searchPath" &&
      node.initializer !== undefined
    ) {
      const value =
        ts.isJsxExpression(node.initializer) && node.initializer.expression !== undefined
          ? node.initializer.expression
          : node.initializer;
      if (isText(value)) named.push(value.text);
      else if (!(ts.isIdentifier(value) && value.text === "searchPath")) {
        named.push(`${file}: ${value.getText()}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(parse(file, source));
  return named;
}

describe("typed suggestions: a route a typed field reads sits out every re-read of its page", () => {
  const suggestionRoutes = READERS["components/ui/term-combobox.tsx"]?.reads ?? [];
  /**
   * The routes held to the rule: the typed field's, and the one the brief
   * editor reads for the posting title — typed text too, read by the editor's
   * own `fetcher.load`, which the walk over `searchPath` cannot see.
   */
  const typedRoutes = [...suggestionRoutes, "api-occupation-suggestions.tsx"];

  it("the routes the fields name are exactly the typed field's row", () => {
    const named = new Set(
      sourcesUnder(appDir).flatMap((path) =>
        searchPathsNamed(path, readFileSync(path, "utf8")).map(suggestionRouteOf),
      ),
    );
    expect([...named].sort()).toEqual([...suggestionRoutes].sort());
    const planted = (attribute: string) =>
      searchPathsNamed("planted.tsx", `const a = <TermCombobox ${attribute} />;`);
    expect(planted('searchPath={"/api/terms"}')).toEqual(["/api/terms"]);
    expect(planted("searchPath={TERMS_PATH}")).toEqual(["planted.tsx: TERMS_PATH"]);
  });

  it("every such route answers with the shared rule: no re-read after a write, on a clock's pass, or on a move", async () => {
    expect(suggestionRoutes.length).toBeGreaterThan(0);
    for (const file of typedRoutes) {
      expect((await moduleAt(`routes/${file}`)).shouldRevalidate, file).toBe(
        shouldRevalidateTypedSuggestions,
      );
    }
    const page = new URL("http://app.test/profile");
    const moved = new URL("http://app.test/profile?settings=account");
    const rule = shouldRevalidateTypedSuggestions as unknown as (
      args: Record<string, unknown>,
    ) => boolean;
    const asked = { currentParams: {}, nextParams: {}, defaultShouldRevalidate: true };
    const write = { formMethod: "POST", formAction: "/profile", actionStatus: 200 };
    expect(rule({ ...asked, currentUrl: page, nextUrl: page, ...write })).toBe(false);
    expect(rule({ ...asked, currentUrl: page, nextUrl: page })).toBe(false);
    expect(rule({ ...asked, currentUrl: page, nextUrl: moved })).toBe(false);
  });
});

describe("the instruments' spellings (plant a hit, watch it fire)", () => {
  const loaderOnly =
    "export async function loader({ request }: Route.LoaderArgs) {\n  return { hits: [] };\n}\n";
  const withClientLoader = `${loaderOnly}export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {\n  return guardRead(serverLoader);\n}\n`;

  it("a clientLoader needs a guarded row, and a guarded row needs the clientLoader through guardRead", () => {
    expect(judge("planted.tsx", withClientLoader, undefined)).toEqual([
      "planted.tsx exports a clientLoader but has no row — add it to READ_POSTURE",
    ]);
    expect(judge("planted.tsx", loaderOnly, undefined)).toEqual([]);
    expect(judge("planted.tsx", withClientLoader, guarded)).toEqual([]);
    expect(judge("planted.tsx", loaderOnly, guarded)).toEqual([
      "planted.tsx is guarded but exports no clientLoader",
      "planted.tsx is guarded but its clientLoader does not go through guardRead",
    ]);
    expect(
      judge(
        "planted.tsx",
        `${loaderOnly}export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {\n  return serverLoader();\n}\n`,
        guarded,
      ),
    ).toEqual(["planted.tsx is guarded but its clientLoader does not go through guardRead"]);
    expect(judge("planted.tsx", withClientLoader, PLANTED_PENDING)).toEqual([
      "planted.tsx exports a clientLoader but is registered pending — flip it to guarded",
    ]);
  });

  it("a page a panel reads guards the panel's read alone, and only such a page singles it out", () => {
    const panelOnly = `${loaderOnly}export async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {\n  return isPanelRead(request) ? guardRead(serverLoader) : serverLoader();\n}\n`;
    for (const file of PANEL_READ_ONLY) {
      expect(judge(file, panelOnly, guarded), file).toEqual([]);
      expect(judge(file, withClientLoader, guarded), file).toEqual([
        `${file} is a page a panel reads but its clientLoader does not single out the panel's read`,
      ]);
    }
    expect(PANEL_READ_ONLY.length).toBeGreaterThan(0);
    expect(judge("planted.tsx", panelOnly, guarded)).toEqual([
      "planted.tsx singles out a panel's read but is not in PANEL_READ_ONLY",
    ]);
  });

  it("a pending row names its issue by key and title, and a row's module has the seat that is read", () => {
    expect(judge("planted.tsx", loaderOnly, PLANTED_PENDING)).toEqual([]);
    const keyless = {
      posture: "pending",
      issue: "#" as `#${number}`,
      title: PLANTED_PENDING.title,
    };
    expect(judge("planted.tsx", loaderOnly, keyless as Posture)).toEqual([
      "planted.tsx is pending without the key of the issue that owns it",
    ]);
    expect(judge("planted.tsx", loaderOnly, { ...PLANTED_PENDING, title: "Later" })).toEqual([
      "planted.tsx is pending without the title of the issue that owns it",
    ]);
    expect(judge("gone.tsx", "export function action() {}\n", PLANTED_PENDING)).toEqual([
      "gone.tsx is in the ledger but exports no loader to read",
    ]);
    expect(judge("post.tsx", loaderOnly, { ...PLANTED_PENDING, carriedAs: "POST" })).toEqual([
      "post.tsx is in the ledger but exports no action to read",
    ]);
    expect(
      judge("post.tsx", "export async function action() {}\n", {
        ...PLANTED_PENDING,
        carriedAs: "POST",
      }),
    ).toEqual([]);
  });

  it("a read carried as a POST is guarded in its clientAction through guardPostedRead, and only a POST row may be", () => {
    const actionOnly =
      "export async function action({ request }: Route.ActionArgs) {\n  return { total: 0 };\n}\n";
    const guardedAction = `${actionOnly}export async function clientAction({ serverAction }: Route.ClientActionArgs) {\n  return guardPostedRead(serverAction);\n}\n`;
    const sendGuarded = `${actionOnly}export async function clientAction({ serverAction }: Route.ClientActionArgs) {\n  return guardTransport(serverAction);\n}\n`;
    const pendingPost = { ...PLANTED_PENDING, carriedAs: "POST" } as const;

    expect(judge("post.tsx", guardedAction, guardedPost)).toEqual([]);
    expect(judge("post.tsx", actionOnly, guardedPost)).toEqual([
      "post.tsx is guarded but exports no clientAction",
      "post.tsx is guarded but its clientAction does not go through guardPostedRead",
    ]);
    // The send's guard is not the read's: its answer is the "could not send" Banner's.
    expect(judge("post.tsx", sendGuarded, guardedPost)).toEqual([
      "post.tsx is guarded but its clientAction does not go through guardPostedRead",
    ]);
    expect(judge("post.tsx", guardedAction, pendingPost)).toEqual([
      "post.tsx exports a clientAction but is registered pending — flip it to guarded",
    ]);
    expect(judge("post.tsx", guardedAction, undefined)).toEqual([
      "post.tsx guards a read carried as a POST but has no row — add it to READ_POSTURE",
    ]);
    expect(judge("post.tsx", `${loaderOnly}${guardedAction}`, guarded)).toContain(
      "post.tsx guards a read carried as a POST but its row is not carriedAs POST",
    );
    expect(
      judge(
        "post.tsx",
        `${guardedAction}export async function clientLoader({ serverLoader }: Route.ClientLoaderArgs) {\n  return guardRead(serverLoader);\n}\n`,
        guardedPost,
      ),
    ).toEqual(["post.tsx is read as a POST but exports a clientLoader"]);
  });

  it("the export reader sees the const form and a re-export, and not a mention or a longer name", () => {
    expect(readSeats("a.tsx", "export const clientLoader = async () => null;\n")).toMatchObject({
      clientLoader: true,
    });
    expect(
      readSeats("a.tsx", "const guard = 1;\nexport { guard as clientLoader };\n"),
    ).toMatchObject({ clientLoader: true });
    expect(readSeats("a.tsx", 'export { clientLoader, loader } from "./other";\n')).toEqual({
      loader: true,
      action: false,
      clientLoader: true,
      clientAction: false,
    });
    expect(
      readSeats(
        "a.tsx",
        "// the route's clientLoader keeps the page\nexport function clientLoaderHelper() {}\nfunction clientLoader() {}\nexport { clientLoader as inner };\n",
      ),
    ).toEqual({ loader: false, action: false, clientLoader: false, clientAction: false });
    expect(
      readSeats("a.tsx", "export async function action() {}\nexport const clientAction = 1;\n"),
    ).toEqual({ loader: false, action: true, clientLoader: false, clientAction: true });
  });

  it("the counter sees a .load however it is reached — called, kept in a ref, destructured — and nothing else", () => {
    expect(
      loadReferences(
        "a.tsx",
        "void fetcher.load(href);\nawait a.b.load(`/x/${id}`);\nrefresh = () => read.load(action);\nmaybe?.load(1);\n",
      ),
    ).toBe(4);
    // The brief editor's shape: the function goes into a ref and the ref is called.
    expect(
      loadReferences(
        "a.tsx",
        "const loadCount = useRef(countFetcher.load);\nloadCount.current = countFetcher.load;\nvoid loadCount.current(href);\n",
      ),
    ).toBe(2);
    expect(
      loadReferences(
        "a.tsx",
        'const { load } = fetcher;\nconst { load: read } = other;\nconst viaKey = fetcher["load"];\n',
      ),
    ).toBe(3);
    expect(
      loadReferences(
        "a.tsx",
        '// fetcher.load(href) in prose\nconst text = "fetcher.load(href)";\nload(href);\nfetcher.loader(href);\nconst [load] = pair;\nconst row = { load: 1 };\n',
      ),
    ).toBe(0);
  });

  it("a read that is added, dropped or left without a row is a problem", () => {
    const ledger = { "components/a.tsx": { refs: 2, reads: ["api-a.tsx"] } };
    expect(judgeReaders({ "components/a.tsx": 2 }, ledger)).toEqual([]);
    expect(judgeReaders({ "components/a.tsx": 3 }, ledger)).toEqual([
      "components/a.tsx names .load 3 time(s), the ledger says 2",
    ]);
    expect(judgeReaders({ "components/a.tsx": 2, "components/b.tsx": 1 }, ledger)).toEqual([
      "components/b.tsx names .load 1 time(s) but has no row — add it to READERS",
    ]);
    expect(judgeReaders({}, ledger)).toEqual(["components/a.tsx is in READERS but names no .load"]);
    // A row with no route must say what its `.load` is; a row with routes must not.
    expect(
      judgeReaders({ "components/c.tsx": 1 }, { "components/c.tsx": { refs: 1, reads: [] } }),
    ).toEqual(["components/c.tsx reads no route and does not say what its .load is"]);
    expect(
      judgeReaders(
        { "components/a.tsx": 2 },
        { "components/a.tsx": { refs: 2, reads: ["api-a.tsx"], notARead: "not a fetcher's load" } },
      ),
    ).toEqual(["components/a.tsx reads routes and also says its .load is not a read"]);
  });
});

/** Every route module, loaded only when the table asks for it. */
const routeModules = import.meta.glob<{ clientLoader?: unknown; clientAction?: unknown }>(
  "./routes/*.tsx",
);

describe("every guarded route's clientLoader keeps a failed read out of the boundary", () => {
  const guardedFiles = Object.entries(READ_POSTURE)
    .filter(([, posture]) => posture.posture === "guarded" && posture.carriedAs !== "POST")
    .map(([file]) => file)
    .sort();

  it("the table reaches every guarded module", () => {
    for (const file of guardedFiles) expect(routeModules[`./routes/${file}`], file).toBeDefined();
    for (const file of PANEL_READ_ONLY) expect(guardedFiles, file).toContain(file);
  });

  /** A read as a hosting panel sends it, and the same URL as a move to the page asks for it. */
  const panelRead = () => new Request("http://app.test/read?job=1&_panel=1");
  const pageRead = () => new Request("http://app.test/read?job=1");

  for (const file of guardedFiles) {
    it(`${file}: a fetch TypeError answers readFailed, an answer passes through, a 404 and a redirect are thrown on`, async () => {
      const load = routeModules[`./routes/${file}`];
      if (load === undefined) throw new Error(`${file} is not a route module`);
      const { clientLoader } = await load();
      expect(typeof clientLoader, file).toBe("function");
      const run = clientLoader as (args: {
        request: Request;
        serverLoader: () => Promise<unknown>;
      }) => Promise<unknown>;

      const failed = await run({
        request: panelRead(),
        serverLoader: async () => {
          throw new TypeError("Failed to fetch");
        },
      });
      expect(isReadFailed(failed), file).toBe(true);

      const settled = { hits: [] };
      expect(await run({ request: panelRead(), serverLoader: async () => settled }), file).toBe(
        settled,
      );

      const notFound = await thrownRouteError(null, { status: 404 });
      await expect(
        run({
          request: panelRead(),
          serverLoader: async () => {
            throw notFound;
          },
        }),
        file,
      ).rejects.toBe(notFound);

      const away = redirect("/signin");
      await expect(
        run({
          request: panelRead(),
          serverLoader: async () => {
            throw away;
          },
        }),
        file,
      ).rejects.toBe(away);

      // A route that is no page guards every read, whatever its URL carries:
      // only the pages named in PANEL_READ_ONLY may let an unmarked read through.
      if (!PANEL_READ_ONLY.includes(file)) {
        const unmarked = await run({
          request: pageRead(),
          serverLoader: async () => {
            throw new TypeError("Failed to fetch");
          },
        });
        expect(isReadFailed(unmarked), file).toBe(true);
      }
    });
  }

  for (const file of PANEL_READ_ONLY) {
    it(`${file}: a read without the panel's marker is the page's — its failure is thrown on, its answer passes through`, async () => {
      const load = routeModules[`./routes/${file}`];
      if (load === undefined) throw new Error(`${file} is not a route module`);
      const { clientLoader } = await load();
      const run = clientLoader as (args: {
        request: Request;
        serverLoader: () => Promise<unknown>;
      }) => Promise<unknown>;

      const cut = new TypeError("Failed to fetch");
      await expect(
        run({
          request: pageRead(),
          serverLoader: async () => {
            throw cut;
          },
        }),
        file,
      ).rejects.toBe(cut);

      const down = await thrownRouteError(null, { status: 503 });
      await expect(
        run({
          request: pageRead(),
          serverLoader: async () => {
            throw down;
          },
        }),
        file,
      ).rejects.toBe(down);

      const settled = { view: null };
      expect(await run({ request: pageRead(), serverLoader: async () => settled }), file).toBe(
        settled,
      );
    });
  }
});

/** The answer as the router unwraps it: `data()` carries its init, a plain value has none. */
function unwrap(answer: unknown): { data: unknown; status: number | undefined } {
  if (typeof answer === "object" && answer !== null && "init" in answer && "data" in answer) {
    const typed = answer as { data: unknown; init: { status?: number } | null };
    return { data: typed.data, status: typed.init?.status };
  }
  return { data: answer, status: undefined };
}

describe("every guarded POST read's clientAction keeps a failed read out of the boundary and out of the send's Banner", () => {
  const guardedPostFiles = Object.entries(READ_POSTURE)
    .filter(([, posture]) => posture.posture === "guarded" && posture.carriedAs === "POST")
    .map(([file]) => file)
    .sort();

  it("the table reaches every guarded POST module", () => {
    expect(guardedPostFiles.length).toBeGreaterThan(0);
    for (const file of guardedPostFiles) {
      expect(routeModules[`./routes/${file}`], file).toBeDefined();
    }
  });

  for (const file of guardedPostFiles) {
    it(`${file}: a fetch TypeError answers readFailed on 503, an answer passes through, a 404 and a redirect are thrown on, and the last cut-off send is left as it was`, async () => {
      const load = routeModules[`./routes/${file}`];
      if (load === undefined) throw new Error(`${file} is not a route module`);
      const { clientAction } = await load();
      expect(typeof clientAction, file).toBe("function");
      const run = clientAction as (args: {
        serverAction: () => Promise<unknown>;
      }) => Promise<unknown>;
      const cut = async () => {
        throw new TypeError("Failed to fetch");
      };

      clearLastSend();
      const failed = unwrap(await run({ serverAction: cut }));
      expect(isReadFailed(failed.data), file).toBe(true);
      expect(failed.status, file).toBe(TRANSPORT_FAILED_STATUS);
      // A failed read is no cut-off send.
      expect(readLastSend(), file).toBeNull();

      const settled = { total: 0 };
      expect(await run({ serverAction: async () => settled }), file).toBe(settled);

      const notFound = await thrownRouteError(null, { status: 404 });
      await expect(
        run({
          serverAction: async () => {
            throw notFound;
          },
        }),
        file,
      ).rejects.toBe(notFound);

      const away = redirect("/signin");
      await expect(
        run({
          serverAction: async () => {
            throw away;
          },
        }),
        file,
      ).rejects.toBe(away);

      // A send cut off on the page stays on record through the read's failure, its answer and its verdict.
      await guardTransport(cut);
      const cutOff = readLastSend();
      expect(cutOff, file).not.toBeNull();
      await run({ serverAction: cut });
      await run({ serverAction: async () => settled });
      await expect(
        run({
          serverAction: async () => {
            throw notFound;
          },
        }),
        file,
      ).rejects.toBe(notFound);
      expect(readLastSend(), file).toBe(cutOff);
      clearLastSend();
    });
  }
});

/** Every layout module, loaded only when the table asks for it. */
const layoutModules = import.meta.glob<{ clientLoader?: unknown; shouldRevalidate?: unknown }>([
  "./layouts/*.tsx",
  "!./layouts/*.test.tsx",
]);

// The tables below ask for the root, every layout and nearly every route, and
// the first of those imports loads most of the app's module graph. Load them
// here, while the file is collected and no time limit runs: inside a test
// body the load counts against that body's limit and passes it on a busy
// machine (ADR-0178). Each `load()` in this file then answers from the module
// cache. The route glob also matches the test files beside the routes, which
// no table names and which must not be imported into this file.
await Promise.all([
  import("./root"),
  ...Object.entries({ ...routeModules, ...layoutModules })
    .filter(([file]) => !file.endsWith(".test.tsx"))
    .map(([, load]) => load()),
]);

/** A route or layout module — or the root — by its path under `app/`, as the route table names it. */
async function moduleAt(
  file: string,
): Promise<{ clientLoader?: unknown; shouldRevalidate?: unknown }> {
  if (file === ROOT.file) return await import("./root");
  const load = { ...routeModules, ...layoutModules }[`./${file}`];
  if (load === undefined) throw new Error(`${file} is not a route or layout module`);
  return await load();
}

/** A router mid-pass over `/page`, one route on it holding `data` — the state a lost timed re-read is judged from. */
function routerMidPass(routeId: string, data: unknown): TimedRereadRouter {
  return {
    state: {
      location: { pathname: "/page", search: "?tab=matched" },
      navigation: { state: "idle" },
      revalidation: "loading",
      matches: [{ route: { id: routeId } }],
      loaderData: { [routeId]: data },
    },
  };
}
const pageRequest = () => new Request("http://app.test/page?tab=matched");

type ClientLoader = (args: {
  request: Request;
  serverLoader: () => Promise<unknown>;
}) => Promise<unknown>;

describe("timed re-reads: the pages that re-read themselves on a clock", () => {
  const sources = sourcesUnder(appDir).map((path) => ({
    file: relative(appDir, path).split("\\").join("/"),
    source: readFileSync(path, "utf8"),
  }));
  const sourceOf = (file: string): string =>
    sources.find((entry) => entry.file === file)?.source ?? "";
  const found = sources
    .filter(({ file, source }) => isTimedRereader(file, source))
    .map(({ file }) => file)
    .sort();

  /** The modules that can be a route's: the root, and everything under `routes/` and `layouts/`. */
  const routeSources = sources.filter(
    ({ file }) => file === ROOT.file || file.startsWith("routes/") || file.startsWith("layouts/"),
  );
  const table = coreRoutes as readonly TableEntry[];
  const idsOf = routeIdsOf(table);

  /**
   * The files that mount a kept clock: every file that imports — or passes
   * on — its hook, or a hook of the same file that calls it, by the name it
   * is exported under, or the whole module. The test fixtures under
   * `testing/` mount it on no page of the table.
   */
  const shipped = Object.fromEntries(
    sources
      .filter(({ file }) => !file.startsWith("testing/"))
      .map(({ file, source }) => [file, source]),
  );
  const closureOf = importClosures(shipped);
  /** One kept clock as the walk finds it: the pages it runs on, and what its source raises its pass under. */
  const walked = KEPT_POLLS.map((poll) => {
    const clocks = clockNames(poll.file, sourceOf(poll.file), poll.hook);
    const hosts = Object.entries(shipped)
      .filter(([file, source]) =>
        relativeImports(file, source).some(
          ({ specifier, names }) =>
            resolveRelative(file, specifier, shipped) === poll.file &&
            names.some((name) => name === "*" || clocks.has(name)),
        ),
      )
      .map(([file]) => file);
    const mountsClock = (file: string): boolean =>
      hosts.includes(file) || hosts.some((host) => closureOf(file).has(host));
    return {
      ...poll,
      hosts,
      pages: pagesOf(table).filter(({ branch }) => branch.some(mountsClock)),
      armsLatch: sourceOf(poll.file).includes(POLL_LATCH),
      raisesMark: sourceOf(poll.file).includes(TIMED_MARK),
    };
  });
  type WalkedPoll = (typeof walked)[number];
  const walkedPoll = (hook: (typeof KEPT_POLLS)[number]["hook"]): WalkedPoll => {
    const poll = walked.find((entry) => entry.hook === hook);
    if (poll === undefined) throw new Error(`${hook} is not a kept clock`);
    return poll;
  };
  const matchPoll = walkedPoll("useVisibleRefresh");
  const importPoll = walkedPoll("useImportPoll");

  afterEach(() => {
    disarmDecisionAckRevalidation();
    endTimedReread();
  });

  /** The clock's own pass over `url`, as each module's `shouldRevalidate` is asked about it. */
  const consult = (url: string) => {
    const here = new URL(`http://app.test${url.replace(/:[A-Za-z]+/g, "1")}`);
    return {
      currentUrl: here,
      nextUrl: new URL(here),
      currentParams: {},
      nextParams: {},
      defaultShouldRevalidate: true,
    };
  };

  /**
   * The modules of `branch` that answer "read" to `poll`'s own pass over
   * `url` — asked with exactly what that clock's source raises around its
   * `revalidate()`, and nothing it does not.
   */
  async function readByThePoll(
    poll: WalkedPoll,
    url: string,
    branch: readonly string[],
  ): Promise<string[]> {
    if (poll.armsLatch) armDecisionAckRevalidation("poll");
    if (poll.raisesMark) beginTimedReread(routerMidPass("root", null));
    const read: string[] = [];
    for (const file of branch) {
      const { shouldRevalidate } = await moduleAt(file);
      const verdict =
        typeof shouldRevalidate === "function"
          ? (shouldRevalidate as (args: ReturnType<typeof consult>) => boolean)(consult(url))
          : true;
      if (verdict) read.push(file);
    }
    disarmDecisionAckRevalidation();
    endTimedReread();
    return read;
  }

  /** Every module `poll`'s pass reads, over all of its pages. */
  async function reachedBy(poll: WalkedPoll): Promise<string[]> {
    const reached = new Set<string>();
    for (const { url, branch } of poll.pages) {
      for (const file of await readByThePoll(poll, url, branch)) reached.add(file);
    }
    return [...reached].sort();
  }

  /** Hand every `clientLoader` in the app a read that fails during a marked pass, under each of its module's ids. */
  async function runEveryClientLoader(): Promise<Record<string, KeeperRun>> {
    const runs: Record<string, KeeperRun> = {};
    for (const { file, source } of routeSources) {
      if (!readSeats(file, source).clientLoader) continue;
      const { clientLoader } = await moduleAt(file);
      const ids = idsOf[file] ?? [];
      const kept: string[] = [];
      for (const id of ids) {
        const held = { rows: [id] };
        beginTimedReread(routerMidPass(id, held));
        const answer = await (clientLoader as ClientLoader)({
          request: pageRequest(),
          serverLoader: async () => {
            throw new TypeError("Failed to fetch");
          },
        }).catch(() => undefined);
        endTimedReread();
        if (answer === held) kept.push(id);
      }
      runs[file] = { ids, kept };
    }
    return runs;
  }

  it("every file that sets an interval and holds revalidate is in the ledger, and every row still does", () => {
    expect(judgeTimedRereaders(found, TIMED_REREADERS)).toEqual([]);
    // Every clock today is kept; none is pending.
    expect(
      Object.entries(TIMED_REREADERS)
        .filter(([, entry]) => entry.posture === "kept")
        .map(([file]) => file)
        .sort(),
    ).toEqual(KEPT_POLLS.map(({ file }) => file).sort());
    expect(Object.values(TIMED_REREADERS).filter((entry) => entry.posture === "pending")).toEqual(
      [],
    );
  });

  it("every kept clock raises the timed mark; the latch is raised by the match cards' clock alone", () => {
    expect(
      walked.map(({ hook, armsLatch, raisesMark }) => ({ hook, armsLatch, raisesMark })),
    ).toEqual([
      { hook: "useVisibleRefresh", armsLatch: true, raisesMark: true },
      { hook: "useImportPoll", armsLatch: false, raisesMark: true },
    ]);
  });

  it("the kept clock raises the mark, and no pending one does", () => {
    for (const [file, entry] of Object.entries(TIMED_REREADERS)) {
      expect(sourceOf(file).includes("beginTimedReread("), file).toBe(entry.posture === "kept");
    }
  });

  it("a pass that is not the clock's lowers the mark: the panel's post-decision re-read", () => {
    const ackHands = sources.filter(({ source }) =>
      source.includes('armDecisionAckRevalidation("ack")'),
    );
    expect(ackHands.map(({ file }) => file)).toEqual(["components/list-detail-panel.tsx"]);
    for (const { file, source } of ackHands) {
      expect(source.includes("endTimedReread()"), file).toBe(true);
    }
  });

  it("the walk finds the pages each kept clock runs on, and no page carries two clocks", () => {
    for (const { hook, hosts } of walked) expect(hosts.length, hook).toBeGreaterThan(0);
    // The candidate's home and queue, the staff queue (it draws its own shell), and two pages inside the staff shell.
    expect(matchPoll.pages.map(({ url }) => url).sort()).toEqual([
      "/",
      "/decisions",
      "/jobs/:jobId",
      "/org",
      "/org/decisions",
    ]);
    // The three pages that re-read while a source is processing. The new-job page draws the same rail and re-reads nothing.
    expect(importPoll.pages.map(({ url }) => url).sort()).toEqual([
      "/company",
      "/jobs/:jobId/brief",
      "/profile",
    ]);
    // One mark serves every clock, so a page mounts one clock at most.
    const polled = walked.flatMap(({ pages }) => pages.map(({ url }) => url));
    expect(new Set(polled).size).toBe(polled.length);
    // Every page hangs under the root, and every module of the table has its ids.
    for (const { branch } of pagesOf(table)) expect(branch[0]).toBe(ROOT.file);
    for (const { pages } of walked) {
      for (const { branch } of pages) {
        for (const file of branch) expect(idsOf[file]?.length, file).toBeGreaterThan(0);
      }
    }
  });

  it("the modules the kept re-reads reach are exactly the modules that keep their page", async () => {
    // One clock at a time: the latch and the mark are module state.
    const reachedPerPoll: Record<string, string[]> = {};
    for (const poll of walked) reachedPerPoll[poll.hook] = await reachedBy(poll);
    expect(reachedPerPoll).toEqual({
      // Four pages' modules and the staff shell they are drawn in; the root is read by no pass.
      useVisibleRefresh: [
        "layouts/staff-shell.tsx",
        "routes/decisions.tsx",
        "routes/home.tsx",
        "routes/job-room.tsx",
        "routes/org-home.tsx",
      ],
      // The three pages' own modules and nothing above them: neither shell has anything a source's progress moves.
      useImportPoll: ["routes/company.tsx", "routes/job-brief.tsx", "routes/profile.tsx"],
    });
    const reached = [...new Set(Object.values(reachedPerPoll).flat())].sort();
    const runs = await runEveryClientLoader();
    expect(judgeTimedKeepers(reached, runs)).toEqual([]);
    const keeping = Object.entries(runs)
      .filter(([, run]) => run.kept.length > 0)
      .map(([file]) => file)
      .sort();
    expect(keeping).toEqual(reached);
    // The spelling that exempts a clientLoader from the read table is no proof: only a module that kept its page may carry it.
    for (const { file, source } of routeSources) {
      if (namesTimedSeat(source)) expect(runs[file]?.kept.length ?? 0, file).toBeGreaterThan(0);
    }
    // Every clientLoader in the app was run: the guarded reads' and the keepers'.
    expect(Object.keys(runs).length).toBeGreaterThanOrEqual(keeping.length + 20);
  }, 120_000);

  it("unarmed, the match cards' pages veto an identical-URL pass: that clock's pass exists because it arms the latch", async () => {
    for (const { url, branch } of matchPoll.pages) {
      const page = branch[branch.length - 1] ?? "";
      const { shouldRevalidate } = await moduleAt(page);
      expect(
        (shouldRevalidate as (args: ReturnType<typeof consult>) => boolean)(consult(url)),
        page,
      ).toBe(false);
    }
  }, 120_000);

  it("every keeping module's clientLoader passes the server's answers through and throws a failure it cannot answer as it came", async () => {
    const runs = await runEveryClientLoader();
    const keeping = Object.entries(runs).filter(([, run]) => run.kept.length > 0);
    expect(keeping.length).toBeGreaterThan(0);
    for (const [file, { ids }] of keeping) {
      const { clientLoader } = await moduleAt(file);
      const run = clientLoader as ClientLoader;
      const cut = new TypeError("Failed to fetch");
      const lost = async () => {
        throw cut;
      };

      // No clock's pass is marked: the failure is the boundary's, the very one that was thrown.
      await expect(run({ request: pageRequest(), serverLoader: lost }), file).rejects.toBe(cut);

      for (const id of ids) {
        beginTimedReread(routerMidPass(id, { rows: [id] }));
        const settled = { rows: [] };
        expect(await run({ request: pageRequest(), serverLoader: async () => settled }), file).toBe(
          settled,
        );
        // A read of another page during the pass is a move's.
        await expect(
          run({ request: new Request("http://app.test/elsewhere"), serverLoader: lost }),
          file,
        ).rejects.toBe(cut);
        const unauthorized = await thrownRouteError(null, { status: 401 });
        await expect(
          run({
            request: pageRequest(),
            serverLoader: async () => {
              throw unauthorized;
            },
          }),
          file,
        ).rejects.toBe(unauthorized);
        const away = redirect("/signin");
        await expect(
          run({
            request: pageRequest(),
            serverLoader: async () => {
              throw away;
            },
          }),
          file,
        ).rejects.toBe(away);
        endTimedReread();
      }
    }
  }, 120_000);
});

describe("timed re-reads: the parts the same pass re-reads", () => {
  const all = Object.fromEntries(
    readdirSyncDeep(appDir).map((path) => [
      relative(appDir, path).split("\\").join("/"),
      readFileSync(path, "utf8"),
    ]),
  );
  const found = Object.fromEntries(
    Object.entries(all)
      .filter(([file]) => isSource(file.split("/").pop() ?? "") && !file.startsWith("testing/"))
      .filter(([file]) => !/\.test-helper\./.test(file))
      .filter(([file, source]) => readsFailedAnswer(file, source))
      .map(([file, source]) => [file, takesTimedRule(file, source)]),
  );

  it("every file that tells a failed read from content is in the ledger with its stance, and every row still does", () => {
    expect(judgeFailedAnswerReaders(found, FAILED_ANSWER_READERS, (file) => all[file])).toEqual([]);
    expect(Object.keys(found).sort()).toEqual(Object.keys(FAILED_ANSWER_READERS).sort());
    // Seven files tell a failed answer from content today: six take the rule, one never tells; none is pending.
    expect(Object.keys(found)).toHaveLength(7);
    expect(
      Object.values(FAILED_ANSWER_READERS).filter((entry) => entry.timed === "pending"),
    ).toEqual([]);
  });

  it("the guard marks a read that fails inside a running pass, and no other", async () => {
    const cut = async () => {
      throw new TypeError("Failed to fetch");
    };
    expect(await guardRead(cut)).toEqual({ readFailed: true });
    const pass = beginTimedReread(routerMidPass("routes/org-decisions", {}));
    try {
      expect(await guardRead(cut)).toEqual({ readFailed: true, timed: true });
    } finally {
      endTimedReread(pass);
    }
    expect(await guardRead(cut)).toEqual({ readFailed: true });
  });
});

describe("the failed-answer table's instruments (plant a hit, watch it fire)", () => {
  it("a reader is a file that draws the guard's test as a value by a relative path, or reads the answer's field by its name", () => {
    const at = "components/a.tsx";
    for (const source of [
      'import { isReadFailed } from "../lib/transport-failure";\n',
      'import { isReadFailed as failed } from "../lib/transport-failure";\n',
      'import { isTimedReadFailed } from "../lib/transport-failure.ts";\n',
      'import * as transport from "../lib/transport-failure";\n',
      "const failed = answer.readFailed === true;\n",
      'const failed = "readFailed" in answer;\n',
      'const failed = answer["readFailed"] === true;\n',
      "const { readFailed } = answer;\n",
      "const { readFailed: failed } = answer;\n",
      'const failed = Object.hasOwn(answer, "readFailed");\n',
    ]) {
      expect(readsFailedAnswer(at, source)).toBe(true);
    }
    for (const source of [
      'import type { ReadFailed } from "../lib/transport-failure";\n',
      'import { type ReadFailed, guardRead } from "../lib/transport-failure";\n',
      'import { isReadFailed } from "../lib/another";\n',
      '// isReadFailed(answer)\nconst status = "readFailed";\nconst row = { readFailed: true };\n',
    ]) {
      expect(readsFailedAnswer(at, source)).toBe(false);
    }
    // The guard's home and the rule's define the answer; they are not parts.
    expect(
      readsFailedAnswer(
        "lib/timed-read-failure.ts",
        'import { isReadFailed } from "./transport-failure";\n',
      ),
    ).toBe(false);
  });

  it("taking the rule is drawing it as a value from its home", () => {
    expect(
      takesTimedRule(
        "components/a.tsx",
        'import { useHeardReadFailure } from "../lib/timed-read-failure";\n',
      ),
    ).toBe(true);
    expect(
      takesTimedRule(
        "lib/a.ts",
        'import { heardReadFailure as heard } from "./timed-read-failure";\n',
      ),
    ).toBe(true);
    expect(
      takesTimedRule(
        "lib/a.ts",
        '// heardReadFailure\nimport { other } from "./timed-read-failure";\n',
      ),
    ).toBe(false);
  });

  it("a reader that is added, dropped, loses the rule or loses its proof is a problem", () => {
    const proof = { file: "components/a.test.tsx", title: "stays silent" };
    const ledger: Record<string, TimedStance> = { "components/a.tsx": { timed: "silent", proof } };
    const proofs = (file: string) =>
      file === proof.file
        ? 'it("stays silent", async () => {\n  await timedPass(router);\n});\n'
        : undefined;
    expect(judgeFailedAnswerReaders({ "components/a.tsx": true }, ledger, proofs)).toEqual([]);
    expect(judgeFailedAnswerReaders({ "components/a.tsx": false }, ledger, proofs)).toEqual([
      "components/a.tsx is silent in the ledger but does not take the rule (heardReadFailure)",
    ]);
    expect(
      judgeFailedAnswerReaders(
        { "components/a.tsx": true, "components/b.tsx": false },
        ledger,
        proofs,
      ),
    ).toEqual([
      "components/b.tsx tells a failed read from content but has no row — add it to FAILED_ANSWER_READERS",
    ]);
    expect(judgeFailedAnswerReaders({}, ledger, proofs)).toEqual([
      "components/a.tsx is in FAILED_ANSWER_READERS but tells no failed read from content",
    ]);
    expect(judgeFailedAnswerReaders({ "components/a.tsx": true }, ledger, () => undefined)).toEqual(
      ["components/a.tsx: its proof components/a.test.tsx is not on disk"],
    );
    // A proof whose case was renamed away, or that no longer runs a clock's pass.
    // The pass has to be in that case's own body: another case's, a comment's or a mention's does not count.
    for (const elsewhere of [
      'it("stays silent", () => {\n  expect(true).toBe(true);\n});\nit("other", async () => {\n  await timedPass(router);\n});\n',
      '// it("stays silent", async () => { await timedPass(router); });\n',
      'const title = \\\'it("stays silent"\\\';\nit("other", async () => {\n  await timedPass(router);\n});\n',
    ]) {
      expect(
        judgeFailedAnswerReaders({ "components/a.tsx": true }, ledger, () => elsewhere),
      ).toEqual([
        "components/a.tsx: components/a.test.tsx has no case of that title that runs a clock's pass",
      ]);
    }
    for (const gone of [
      'it("different title", async () => {\n  await timedPass(router);\n});\n',
      'it("stays silent", () => {});\n',
    ]) {
      expect(judgeFailedAnswerReaders({ "components/a.tsx": true }, ledger, () => gone)).toEqual([
        "components/a.tsx: components/a.test.tsx has no case of that title that runs a clock's pass",
      ]);
    }
    expect(
      judgeFailedAnswerReaders(
        { "components/a.tsx": true },
        { "components/a.tsx": { timed: "never-tells", why: "keeps the last count" } },
        proofs,
      ),
    ).toEqual(["components/a.tsx takes the rule (heardReadFailure) but its row says never-tells"]);
    expect(
      judgeFailedAnswerReaders(
        { "components/a.tsx": false },
        { "components/a.tsx": { timed: "never-tells", why: " " } },
        proofs,
      ),
    ).toEqual(["components/a.tsx never tells and does not say why"]);
    // No reader is pending today; the stance stays for the next one, and these rows plant it.
    const pending: TimedStance = {
      timed: "pending",
      issue: "#1",
      title: "a part that still tells",
    };
    expect(
      judgeFailedAnswerReaders(
        { "components/a.tsx": false },
        { "components/a.tsx": pending },
        proofs,
      ),
    ).toEqual([]);
    expect(
      judgeFailedAnswerReaders(
        { "components/a.tsx": false },
        { "components/a.tsx": { ...pending, title: " " } },
        proofs,
      ),
    ).toEqual(["components/a.tsx is pending without an issue key and its title"]);
    expect(
      judgeFailedAnswerReaders(
        { "components/a.tsx": true },
        { "components/a.tsx": pending },
        proofs,
      ),
    ).toEqual(["components/a.tsx takes the rule (heardReadFailure) but its row says pending"]);
  });
});

describe("the timed table's instruments (plant a hit, watch it fire)", () => {
  it("a clock is an interval and a revalidate in one file, however each is reached", () => {
    expect(
      isTimedRereader(
        "a.tsx",
        "const timer = setInterval(() => {\n  if (revalidator.state === 'idle') revalidator.revalidate();\n}, 5000);\n",
      ),
    ).toBe(true);
    // The match cards' shape: the beat calls a hand kept in module state, and the hand calls `revalidate`.
    expect(
      isTimedRereader(
        "a.ts",
        "const start = () => {\n  void revalidate();\n};\nreplacer = start;\nwindow.setInterval(() => replacer?.(), 15000);\n",
      ),
    ).toBe(true);
    // Destructured under another name, and handed over without being called.
    expect(
      isTimedRereader(
        "a.tsx",
        "const { revalidate: reread } = useRevalidator();\nsetInterval(() => void reread(), 5000);\n",
      ),
    ).toBe(true);
    expect(isTimedRereader("a.tsx", "setInterval(revalidator.revalidate, 5000);\n")).toBe(true);
    expect(
      isTimedRereader("a.tsx", "const again = useRevalidator();\nsetInterval(tick, 5000);\n"),
    ).toBe(true);
    // The interval under another name, and reached by key.
    expect(
      isTimedRereader(
        "a.tsx",
        "const every = setInterval;\nevery(() => revalidator.revalidate(), 5000);\n",
      ),
    ).toBe(true);
    expect(
      isTimedRereader(
        "a.tsx",
        'window["setInterval"](() => revalidator.revalidate(), 5000);\nglobalThis.setInterval(tick, 1);\n',
      ),
    ).toBe(true);
    expect(isTimedRereader("a.tsx", "setInterval(() => setNow(Date.now()), 1000);\n")).toBe(false);
    expect(isTimedRereader("a.tsx", "void revalidator.revalidate();\n")).toBe(false);
    expect(
      isTimedRereader(
        "a.tsx",
        '// setInterval(() => revalidate(), 1)\nconst text = "setInterval(revalidate)";\nconst revalidate = 1;\nconst setInterval = 2;\n',
      ),
    ).toBe(false);
  });

  it("a clock that is added, dropped or left without its owner is a problem", () => {
    const ledger: Record<string, TimedPosture> = { "lib/a.ts": { posture: "kept" } };
    expect(judgeTimedRereaders(["lib/a.ts"], ledger)).toEqual([]);
    expect(judgeTimedRereaders(["lib/a.ts", "components/b.tsx"], ledger)).toEqual([
      "components/b.tsx re-reads its page on a clock but has no row — add it to TIMED_REREADERS",
    ]);
    expect(judgeTimedRereaders([], ledger)).toEqual([
      "lib/a.ts is in TIMED_REREADERS but re-reads nothing on a clock",
    ]);
    expect(
      judgeTimedRereaders(["lib/a.ts"], {
        "lib/a.ts": { posture: "pending", issue: "#" as `#${number}`, title: "Later" },
      }),
    ).toEqual([
      "lib/a.ts is pending without the key of the issue that owns it",
      "lib/a.ts is pending without the title of the issue that owns it",
    ]);
  });

  it("a reached module keeps its page under every id, and a module no clock reaches keeps none", () => {
    const one = { ids: ["routes/a"], kept: ["routes/a"] };
    const guardedRead = { ids: ["routes/api-b"], kept: [] };
    expect(judgeTimedKeepers(["routes/a.tsx"], { "routes/a.tsx": one })).toEqual([]);
    expect(
      judgeTimedKeepers(["routes/a.tsx"], { "routes/a.tsx": one, "routes/api-b.tsx": guardedRead }),
    ).toEqual([]);
    // Reached, and no clientLoader at all — or one that answers something else.
    expect(judgeTimedKeepers(["routes/a.tsx"], {})).toEqual([
      "routes/a.tsx is read by a kept timed re-read but its clientLoader does not answer a lost one from the router's data",
    ]);
    expect(
      judgeTimedKeepers(["routes/a.tsx"], { "routes/a.tsx": { ids: ["routes/a"], kept: [] } }),
    ).toEqual([
      "routes/a.tsx is read by a kept timed re-read but its clientLoader does not answer a lost one from the router's data",
    ]);
    // Mounted twice, named once.
    expect(
      judgeTimedKeepers(["routes/a.tsx"], {
        "routes/a.tsx": { ids: ["routes/a", "routes/org-a"], kept: ["routes/a"] },
      }),
    ).toEqual([
      "routes/a.tsx keeps its page as routes/a but the route table also mounts it as routes/org-a",
    ]);
    expect(judgeTimedKeepers([], { "routes/a.tsx": one })).toEqual([
      "routes/a.tsx keeps a page no kept timed re-read reaches",
    ]);
  });

  it("a clientLoader that names the timed seat needs no read row, and may not have one", () => {
    const keeper =
      'export async function loader() {\n  return { rows: [] };\n}\nexport async function clientLoader({ request, serverLoader }: Route.ClientLoaderArgs) {\n  return keepThroughTimedReread(["routes/page"], request, serverLoader);\n}\n';
    expect(judge("page.tsx", keeper, undefined)).toEqual([]);
    expect(judge("page.tsx", keeper, guarded)).toContain(
      "page.tsx keeps its page through a timed re-read and also has a row — one clientLoader cannot answer both ways",
    );
  });

  it("the table reader names every page with its modules from the root down, and every module's ids", () => {
    const planted: TableEntry[] = [
      { file: "routes/home.tsx", index: true },
      { file: "routes/decisions.tsx", path: "decisions" },
      { file: "routes/decisions.tsx", path: "org/decisions", id: "routes/org-decisions" },
      {
        file: "layouts/shell.tsx",
        children: [
          { file: "routes/org-home.tsx", path: "org" },
          {
            file: "routes/jobs.tsx",
            path: "jobs",
            children: [{ file: "routes/job-room.tsx", path: ":jobId" }],
          },
        ],
      },
    ];
    expect(pagesOf(planted)).toEqual([
      { url: "/", branch: ["root.tsx", "routes/home.tsx"] },
      { url: "/decisions", branch: ["root.tsx", "routes/decisions.tsx"] },
      { url: "/org/decisions", branch: ["root.tsx", "routes/decisions.tsx"] },
      { url: "/org", branch: ["root.tsx", "layouts/shell.tsx", "routes/org-home.tsx"] },
      { url: "/jobs", branch: ["root.tsx", "layouts/shell.tsx", "routes/jobs.tsx"] },
      {
        url: "/jobs/:jobId",
        branch: ["root.tsx", "layouts/shell.tsx", "routes/jobs.tsx", "routes/job-room.tsx"],
      },
    ]);
    expect(routeIdsOf(planted)).toEqual({
      "root.tsx": ["root"],
      "routes/home.tsx": ["routes/home"],
      "routes/decisions.tsx": ["routes/decisions", "routes/org-decisions"],
      "layouts/shell.tsx": ["layouts/shell"],
      "routes/org-home.tsx": ["routes/org-home"],
      "routes/jobs.tsx": ["routes/jobs"],
      "routes/job-room.tsx": ["routes/job-room"],
    });
  });

  it("the import reader sees a value however it is named here, and no type", () => {
    expect(
      relativeImports(
        "routes/a.tsx",
        'import { useVisibleRefresh as usePoll, type Entry } from "../lib/vanishing";\nimport * as cards from "./home";\nimport Shell from "../shell";\nimport "../side-effect";\n',
      ),
    ).toEqual([
      { specifier: "../lib/vanishing", names: ["useVisibleRefresh"] },
      { specifier: "./home", names: ["*"] },
      { specifier: "../shell", names: ["default"] },
      { specifier: "../side-effect", names: [] },
    ]);
    expect(
      relativeImports(
        "routes/a.tsx",
        'import type { Route } from "./+types/a";\nimport { type A, type B } from "./home";\nimport { useRevalidator } from "react-router";\n// import { x } from "./commented";\n',
      ),
    ).toEqual([]);
  });

  it("a re-export passes a value on like an import, and a specifier may carry its extension", () => {
    expect(
      relativeImports(
        "lib/barrel.ts",
        'export { useVisibleRefresh as usePoll } from "./vanishing";\nexport * from "./cards";\nexport * as fold from "./fold.ts";\nexport type { Entry } from "./vanishing";\nexport { type A } from "./a";\nexport { local };\n',
      ),
    ).toEqual([
      { specifier: "./vanishing", names: ["useVisibleRefresh"] },
      { specifier: "./cards", names: ["*"] },
      { specifier: "./fold.ts", names: ["*"] },
    ]);
    const files = { "lib/vanishing.ts": "", "lib/cards/index.tsx": "", "lib/row.tsx": "" };
    expect(resolveRelative("routes/a.tsx", "../lib/vanishing", files)).toBe("lib/vanishing.ts");
    expect(resolveRelative("routes/a.tsx", "../lib/vanishing.ts", files)).toBe("lib/vanishing.ts");
    expect(resolveRelative("routes/a.tsx", "../lib/cards", files)).toBe("lib/cards/index.tsx");
    expect(resolveRelative("lib/a.ts", "./row", files)).toBe("lib/row.tsx");
    expect(resolveRelative("lib/a.ts", "./gone", files)).toBeUndefined();
  });

  it("a hook of the clock's file that calls the clock's hook is the same clock", () => {
    const source =
      "export function useVisibleRefresh(active: boolean) {}\nexport function useMatchPoll(active: boolean) {\n  useVisibleRefresh(active);\n}\nexport const useDeeper = (active: boolean) => useMatchPoll(active);\nexport function foldVanishing() {\n  return [];\n}\nexport const MATCH_FADE_MS = 300;\n";
    expect([...clockNames("lib/vanishing.ts", source, "useVisibleRefresh")].sort()).toEqual([
      "useDeeper",
      "useMatchPoll",
      "useVisibleRefresh",
    ]);
  });

  it("the import closure follows a value through every file between, and stops at a type", () => {
    const closureOf = importClosures({
      "routes/page.tsx": 'import { Rail } from "../components/rail";\n',
      "components/rail.tsx": 'import { Row } from "./row";\n',
      "components/row.tsx": 'import { useVisibleRefresh } from "../lib/vanishing";\n',
      "lib/vanishing.ts": "export function useVisibleRefresh() {}\n",
      "routes/other.tsx": 'import type { Row } from "../components/row";\n',
      "routes/barreled.tsx": 'import { Row } from "../components";\n',
      "components/index.ts": 'export { Row } from "./row";\n',
      "routes/looped.tsx": 'import { again } from "./looped";\n',
    });
    expect([...closureOf("routes/page.tsx")].sort()).toEqual([
      "components/rail.tsx",
      "components/row.tsx",
      "lib/vanishing.ts",
    ]);
    expect([...closureOf("routes/other.tsx")]).toEqual([]);
    // Through a barrel's re-export.
    expect([...closureOf("routes/barreled.tsx")].sort()).toEqual([
      "components/index.ts",
      "components/row.tsx",
      "lib/vanishing.ts",
    ]);
    expect([...closureOf("routes/looped.tsx")]).toEqual(["routes/looped.tsx"]);
  });
});
