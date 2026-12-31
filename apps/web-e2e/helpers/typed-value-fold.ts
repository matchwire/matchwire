/**
 * The typed values an operation opens (D-311, D-316): a pool's name in the
 * list and in its delete question, a person's name in the erasure question,
 * the word in a combobox's create row, a card's heading and the two values in
 * the import review, the address in an invitation that stayed pending under
 * another role; then seven more confirm questions that carry a name, a
 * domain or a job's title, the legend of an import choice and a combobox's
 * hit row. None of them is on a face until a person has pressed
 * something, so the reflow lane's planted word (`PLANTED_WORD_ROWS`) cannot
 * reach them. One more row rides the pools journey's open scene: the kind tag
 * beside a pool's name, whose sentence carries a job's title (D-317) — the
 * list is drawn without a press, but it is not a face the reflow lane opens.
 * Two more ride the verification journey: the skill chip beside its
 * verification badge and the claim's name in the verification panel, which a
 * room draws only once the person has disclosed to the company and a member
 * has recorded a claim (D-320) — the seeded room has neither. The e2e journeys already walk to every one: where a journey has
 * the scene open it calls `expectTypedValuesFold`, which resizes to the
 * lane's narrowest stop, swaps the named element's text for `PLANTED_WORD`,
 * reads, and puts the text and the viewport back. No opening and no press is
 * added for those. Two are the exception: an aspect's heading and its
 * answer in the saved evaluation a requester reads on the request's page
 * (D-322). No journey had that page open from the requester's seat, so the
 * evaluation-requests journey opens it once for them. Two more are a
 * material's name on the candidate's shelf and on a registered row of the
 * company's import rail (D-327): both sit in a drawer at 320, so those rows
 * name the band that opens it and the reading presses it once. One more is a
 * material's name where a candidate picks which one to share, on a decision
 * card (D-331): no seeded person holds an open material request, so the
 * decisions journey plants one request and one pasted material before the one
 * page it already opens. Two more are a material's name as a hiring team
 * reads it (D-333): on the candidate room's materials row, beside its file
 * mark, and on the evaluation panel's materials row, beside its two links. A
 * room draws the row only for a material shared with the company, and no
 * seeded one is, so the evaluation-requests journey plants one pasted
 * material and its share before the room it already opens, and presses the
 * panel open once on the request's page it already has. One more is a name on
 * a staged row of the import rail, beside “Delete”, before anything is registered
 * (D-335): the import journey's refusal test ends with ten rows staged, and
 * reads the first there. Two more are what a hiring team asked a candidate
 * for and what the posting will ask for later, on the rows of the candidate
 * room's “Sharing request” (D-343): the form-validation journey opens that room
 * with no row, so it plants one request and one declaration, each with content
 * at the field's limit, before the one page it already opens. Three more are
 * the tags a person adds and takes off again (D-355): a skill typed into a
 * posting's form, a skill chosen in the search band, and the pill the search
 * page's condition row draws for it. The seed holds no such skill on a face
 * the reflow lane opens, and the two journeys have each tag on screen.
 *
 * Three readings per call, the planted-word readings of the reflow lane: the
 * word is drawn on more than one line, no box inside the place's container
 * holds content wider than itself, and the page does not overflow. A row
 * marked `beside` adds a fourth: the value's box stays inside the container
 * and overlaps none of the elements on its line (D-327), and no clipping box
 * between the word's line and the named element cuts the word (D-331) — the
 * reflow lane's own reading (`plantedBesideProblems`), called here.
 *
 * What it does not watch: any width but 320 (and the journey's own, for a
 * `wide` row), the text-spacing override, a locale other than the journey's,
 * and an element no row names.
 *
 * An opened menu is read the same way, by `expectOpenedMenuFits` over
 * `OPENED_MENU_ROWS` (D-312): a menu is a floating face, so what is read is
 * the menu against the visible page — its box and every item in it end inside
 * it left to right — and that a word planted in a line of the
 * account menu's identity block is drawn on more than one line.
 *
 * An opened form is read by `expectOpenedFormFits` over `OPENED_FORM_ROWS`
 * (D-321): a form's controls draw no typed value as text, so no word is
 * planted — what is read is the form as the journey filled it, at 320: no box
 * inside it holds content wider than itself and the page does not overflow.
 * A row may also name a label and a button whose words are longer in English
 * (D-324): the same two readings are then taken again with the English
 * catalog's strings in their place, with plain text spacing and with the WCAG
 * 1.4.12 override. A row may name a tab row too (D-326): every reading then
 * also holds the row's shape — each tab's word on one line, the tabs on the
 * row's rule, the button inside the row.
 * Every reading also holds every `select` drawn inside the form (D-328): no
 * option's text is wider than the select's text box. A select's own
 * `scrollWidth` does not show a cut word, so each option's text is laid out
 * in the select's font and measured. A row may name selects one of whose
 * options takes an English string for the planted readings. A select that
 * folds its text is not held to one line (D-332): it must be as high as each
 * option it cannot hold on one line, folded.
 *
 * A count sentence beside another value is read by `expectCountSentenceWhole`
 * over `COUNT_SENTENCE_ROWS` (D-325): the tag of a material's card says when
 * the material answers a request and how many companies see it, and no seeded
 * material is shared with anyone. The journey shares the one it pasted, and
 * the reading plants the longest sentences the catalogue holds for the two
 * values, at 320: the count and its unit are on one line, no box inside the
 * shelf holds content wider than itself and the page does not overflow.
 *
 * A catalogue sentence in a tag beside a value is read by
 * `expectCatalogueTagFolds` over `CATALOGUE_TAG_ROWS` (D-348): the tag that
 * says when a declared material will be asked for is drawn only for a posting
 * that declares one, and its sentence is far longer in English. The reading
 * plants the English catalogue's longest sentence in the tag, at 320, with
 * plain text spacing and with the WCAG 1.4.12 override: the tag lies inside
 * its row, no box inside the section holds content wider than itself and the
 * page does not overflow.
 */

import { expect, type Page, test } from "@playwright/test";
import ts from "typescript";
import enCommon from "../../web/app/locales/en/common.json" with { type: "json" };
import enMaterialRequests from "../../web/app/locales/en/materialRequests.json" with {
  type: "json",
};
import enProfile from "../../web/app/locales/en/profile.json" with { type: "json" };
import enRewrite from "../../web/app/locales/en/rewrite.json" with { type: "json" };
import {
  collectBoxContents,
  collectPageMetrics,
  collectPlantedSurroundings,
  contentWiderThanBox,
  PLANTED_WORD,
  PLANTED_WORD_VIEWPORT,
  pageOverflowPx,
  plantedBesideProblems,
  plantedWordProblems,
  plantUnbrokenWord,
  TEXT_SPACING_CSS,
} from "./reflow-geometry.ts";

/** One element that draws a typed value on a scene a journey opens. */
export interface TypedValueFoldRow {
  /** The name a journey reads the row by. */
  readonly id: string;
  /** The journey that has the scene open, a file of `tests/`. */
  readonly spec: string;
  /**
   * The `data-testid` of the element whose first text is the value. It wears
   * `wrap-anywhere` itself, with five exceptions. A combobox's row: the id is
   * the row's button and the class sits on the label inside it. A confirm's
   * question: the id is the span the consumer wraps the sentence in, and the
   * class sits on the question's paragraph inside the shared `Confirm`. The
   * room's skills: the id is the list and the class sits on the name inside
   * the first skill's chip. A chosen skill in the search band: the id is the
   * list item and the class sits on the tag inside it. The search page's
   * condition pill: the id is the pill and the class sits on its sentence.
   */
  readonly testId: string;
  /** `testId` ends in a record's id, which the journey hands in. */
  readonly record?: true;
  /** The place's container: no box inside it may hold content wider than itself. */
  readonly box: string;
  /** Read again at the journey's own viewport: the row ran out of its box at every width. */
  readonly wide?: true;
  /**
   * The `data-testid` of the band that opens the container where it is a
   * drawer at the reading's width: pressed once, only while the container is
   * not drawn. The drawer is left open.
   */
  readonly band?: string;
  /**
   * The value shares its line with other elements (a status, a control): also
   * read that the value's box lies inside the container, and that it and its
   * siblings lie on top of none of each other. "Nothing wider than its box"
   * does not see a value a clipping box cut, nor two boxes overlapping. The
   * row also takes the reflow lane's `plantedBesideProblems` with the
   * container as its vessel: a box that clips the word — one line with an
   * ellipsis, a clamp at two — is red, and so is a value with nothing beside it.
   */
  readonly beside?: true;
}

/**
 * Where a journey plants `PLANTED_WORD`. Every row names one value that wears
 * `wrap-anywhere`: take the class off and the row is red. The nine question
 * rows share one class, the shared `Confirm`'s: take that one off and all
 * nine are red. Not an exemption
 * table — every row is read exactly once, by the journey its `spec` names,
 * and `typedValueFoldCallProblems` holds the journeys to that.
 */
export const TYPED_VALUE_FOLD_ROWS = [
  {
    id: "pool-name",
    spec: "pools.spec.ts",
    testId: "pool-link-",
    record: true,
    box: '[data-testid="pools-list"]',
  },
  {
    id: "pool-delete-question",
    spec: "pools.spec.ts",
    testId: "pool-delete-question-",
    record: true,
    box: '[data-testid="pools-list"]',
  },
  {
    id: "erase-person-question",
    spec: "deletion.spec.ts",
    testId: "erase-person-question",
    box: '[data-testid="settings-modal"]',
  },
  {
    id: "combobox-create-row",
    spec: "profile.spec.ts",
    testId: "skills-bulk-create",
    box: '[data-testid="skills-bulk-listbox"]',
    wide: true,
  },
  {
    id: "import-conflict-title",
    spec: "import.spec.ts",
    testId: "import-conflict-entry-title",
    box: '[data-testid="import-conflict-entry"]',
  },
  {
    id: "import-draft-title",
    spec: "import.spec.ts",
    testId: "import-draft-entry-title",
    box: '[data-testid="import-draft-entry"]',
  },
  {
    id: "import-draft-value",
    spec: "import.spec.ts",
    testId: "import-draft-value",
    box: '[data-testid="import-conflict-entry"]',
  },
  {
    id: "import-current-value",
    spec: "import.spec.ts",
    testId: "import-current-value",
    box: '[data-testid="import-conflict-entry"]',
  },
  {
    id: "invite-pending-other-role",
    spec: "org.spec.ts",
    testId: "org-invite-failure-pending",
    box: '[data-testid="org-members-error"]',
  },
  // The questions whose fold is the shared `Confirm`'s own (D-316).
  {
    id: "delete-question",
    spec: "deletion.spec.ts",
    testId: "delete-question",
    box: '[data-testid="settings-modal"]',
  },
  {
    id: "leave-question",
    spec: "deletion.spec.ts",
    testId: "leave-question",
    box: '[data-testid="settings-modal"]',
  },
  {
    id: "sso-delete-question",
    spec: "staff-sso.spec.ts",
    testId: "org-sso-delete-question",
    box: '[data-testid="org-sso-provider"]',
  },
  {
    id: "seat-switch-question",
    spec: "pipeline.spec.ts",
    testId: "room-seat-question-on_hold",
    box: '[data-testid="settings-seat"]',
  },
  {
    id: "stage-move-question",
    spec: "pipeline.spec.ts",
    testId: "transition-question-screening_passed",
    box: '[data-testid="candidacy-moves"]',
  },
  {
    id: "schedule-cancel-question",
    spec: "decisions-staff.spec.ts",
    testId: "record-undo-question-",
    record: true,
    box: '[data-testid="decisions-log"]',
  },
  {
    id: "interview-cancel-question",
    spec: "decisions.spec.ts",
    testId: "record-cancel-question-",
    record: true,
    box: '[data-testid="decisions-log"]',
  },
  // A choice's legend and a combobox's hit row (D-316).
  {
    id: "import-conflict-legend",
    spec: "import.spec.ts",
    testId: "import-conflict-field-position-legend",
    box: '[data-testid="import-conflict-entry"]',
  },
  {
    id: "combobox-hit-row",
    spec: "consent.spec.ts",
    testId: "refusals-picker-option-0",
    box: '[data-testid="refusals-picker-listbox"]',
    wide: true,
  },
  // The kind tag in a pool's row: the tag itself wears the class (D-317).
  {
    id: "pool-kind",
    spec: "pools.spec.ts",
    testId: "pool-kind-",
    record: true,
    box: '[data-testid="pools-list"]',
  },
  // The candidate room once a claim carries a record: the skill's name in the
  // chip beside its verification badge, and the claim's name in the
  // verification panel's row (D-320).
  {
    id: "room-skill-beside-badge",
    spec: "verification.spec.ts",
    testId: "candidate-skills",
    box: '[data-testid="candidate-skills"]',
  },
  {
    id: "verification-claim-label",
    spec: "verification.spec.ts",
    testId: "claim-label-/work/0",
    box: '[data-testid="verification-panel"]',
  },
  // The request's page as the requester reads it: an aspect's heading and its
  // answer in the saved evaluation's card (D-322). The journey's job defines
  // no aspects, so the journey plants one answered pair before it opens the page.
  {
    id: "saved-evaluation-aspect",
    spec: "evaluation-requests.spec.ts",
    testId: "saved-evaluation-aspect",
    box: '[data-testid="request-candidates"]',
  },
  {
    id: "saved-evaluation-answer",
    spec: "evaluation-requests.spec.ts",
    testId: "saved-evaluation-answer",
    box: '[data-testid="request-candidates"]',
  },
  // A material's name, whole on its card and on its row (D-327): the
  // candidate's shelf, and a registered row of the company's import rail. Both
  // containers are drawers at 320, opened by their band.
  {
    id: "shelf-material-name",
    spec: "import.spec.ts",
    testId: "material-label-",
    record: true,
    box: '[data-testid="import-tray"]',
    band: "import-drawer-toggle",
    beside: true,
  },
  {
    id: "rail-registered-name",
    spec: "company-import-retry.spec.ts",
    testId: "import-row-label",
    box: '[data-testid="import-tray"]',
    band: "import-drawer-toggle",
    beside: true,
  },
  // A material's name where the candidate picks which one to share (D-331):
  // an option of the decision card's picker, beside its radio. The name wears
  // `wrap-anywhere` alone; cut it to one line again and the row is red.
  {
    id: "decision-material-option-name",
    spec: "decisions.spec.ts",
    testId: "decision-material-name-",
    record: true,
    box: '[data-testid="decision-material-picker"]',
    beside: true,
  },
  // A shared material's name as a hiring team reads it (D-333): the candidate
  // room's row, where the name and its file mark are one unit, and the
  // evaluation panel's row, where the name folds beside its two links. Each
  // name wears `wrap-anywhere` alone; cut it to one line again and its row is red.
  // Not read: that the mark and the name stay one unit, and that the links stay
  // on the name's line — take either away and both rows are still green.
  {
    id: "room-material-name",
    spec: "evaluation-requests.spec.ts",
    testId: "room-material-name-",
    record: true,
    box: '[data-testid="room-materials"]',
    beside: true,
  },
  {
    id: "evaluation-panel-material-name",
    spec: "evaluation-requests.spec.ts",
    testId: "evaluation-candidate-material-name-",
    record: true,
    box: '[data-testid="evaluation-candidate-materials"]',
    beside: true,
  },
  // A staged row of the import rail, before it is registered (D-335): the
  // name folds beside “Delete”. The four kinds of staged row are drawn by one
  // part, so the one row read here is the class all four wear. The name wears
  // `wrap-anywhere` alone; cut it to one line again and the row is red.
  // Not read by this row: that “Delete” stays beside the name rather than below
  // it, and the gap between staged rows — the journey reads those two itself,
  // next to its call. The connector picker's result rows are not read here:
  // the accessibility lane opens the picker (`dialog-fit.axe.spec.ts`).
  {
    id: "rail-staged-name",
    spec: "import.spec.ts",
    testId: "import-staged-name",
    box: '[data-testid="import-tray"]',
    band: "import-drawer-toggle",
    beside: true,
  },
  // What a hiring team asked a candidate for, and what the posting will ask
  // for at a later stage (D-343): the kind and the content on a row of the
  // candidate room's “Sharing request”, beside a state chip. The content is a
  // sentence of up to a thousand characters, so the journey plants both at the
  // field's limit: the word takes the kind's place and the content stays in the
  // same element, and a row that hides what it cannot hold cuts it at any
  // number of lines. Each wears
  // `wrap-anywhere` alone; cut it to one line again and its row is red.
  // Not read: that the chip and the date sit under a folded name, the rule
  // between rows, and the order on the line.
  {
    id: "room-request-name",
    spec: "staff-form-validation-locale.spec.ts",
    testId: "room-material-request-name-",
    record: true,
    box: '[data-testid="room-material-requests"]',
    beside: true,
  },
  {
    id: "room-declaration-name",
    spec: "staff-form-validation-locale.spec.ts",
    testId: "room-material-declaration-name",
    box: '[data-testid="room-material-requests"]',
    beside: true,
  },
  // The tags that end in “× Remove” (D-355). The first two are the shared
  // `Chip`, which folds a removable tag itself: the id is the tag (in the band,
  // the list item around it) and the name is its first text. The third is the
  // search page's own pill, whose sentence sits in a span that wears
  // `wrap-anywhere`. Take the fold off the part and the first two are red; take
  // the class off the pill's sentence and the third is.
  // Not read: that “× Remove” keeps its width and its one line (the part's own
  // classes, D-351), the tags of the other pickers, and a touch screen.
  {
    id: "posting-skill-tag",
    spec: "uiux-resilience.spec.ts",
    testId: "posting-skills-required-chip-0",
    box: '[data-testid="posting-skills-required"]',
  },
  {
    id: "search-band-skill-tag",
    spec: "search.spec.ts",
    testId: "search-band-skills-chip-0",
    box: '[data-testid="search-band-skills"]',
  },
  {
    id: "search-condition-skill",
    spec: "search.spec.ts",
    testId: "search-chip-skl",
    box: '[data-testid="search-cond-row"]',
  },
] as const satisfies readonly TypedValueFoldRow[];

export type TypedValueFoldId = (typeof TYPED_VALUE_FOLD_ROWS)[number]["id"];

/**
 * Read, and optionally rewrite, the first non-blank text node of each named
 * element — the node `plantUnbrokenWord` rewrites. Runs INSIDE the browser
 * through `page.evaluate`, so it closes over nothing. Returns each node's text
 * as it was, `null` where no rendered element carries the id or it holds no
 * text; a row whose `text` is `null` is read and left alone.
 */
export function swapFirstText(
  rows: readonly { readonly testId: string; readonly text: string | null }[],
): (string | null)[] {
  return rows.map((row) => {
    for (const element of document.querySelectorAll(`[data-testid="${row.testId}"]`)) {
      if (element.getClientRects().length === 0) continue;
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        const was = node.textContent ?? "";
        if (was.trim() === "") continue;
        if (row.text !== null) node.textContent = row.text;
        return was;
      }
    }
    return null;
  });
}

/**
 * `swapFirstText` for an element whose word follows a mark (`✦ Polish`): of
 * the rendered elements each `selector` matches that hold text, the one at
 * `nth` has its LAST text swapped. Runs INSIDE the browser through
 * `page.evaluate`. A swap is no proof the string is drawn — the text may sit
 * in a `display: none` child — so the caller reads `lastTextLines` after it
 * (a child hidden any other way still draws a box and is not caught).
 */
export function swapLastText(
  rows: readonly {
    readonly selector: string;
    readonly nth: number;
    readonly text: string | null;
  }[],
): (string | null)[] {
  return rows.map((row) => {
    let seen = 0;
    for (const element of document.querySelectorAll(row.selector)) {
      if (element.getClientRects().length === 0) continue;
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let last: Node | null = null;
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode())
        if ((node.textContent ?? "").trim() !== "") last = node;
      if (last === null) continue;
      if (seen !== row.nth) {
        seen += 1;
        continue;
      }
      const was = last.textContent ?? "";
      if (row.text !== null) last.textContent = row.text;
      return was;
    }
    return null;
  });
}

/**
 * The lines the text `swapLastText` swaps is drawn on, per row: 0 where no
 * element matches or the text draws no box. Runs INSIDE the browser through
 * `page.evaluate`.
 */
export function lastTextLines(
  rows: readonly { readonly selector: string; readonly nth: number }[],
): number[] {
  return rows.map((row) => {
    let seen = 0;
    for (const element of document.querySelectorAll(row.selector)) {
      if (element.getClientRects().length === 0) continue;
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let last: Node | null = null;
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode())
        if ((node.textContent ?? "").trim() !== "") last = node;
      if (last === null) continue;
      if (seen !== row.nth) {
        seen += 1;
        continue;
      }
      const range = document.createRange();
      range.selectNodeContents(last);
      const tops = new Set<number>();
      for (const rect of range.getClientRects()) if (rect.width > 0) tops.add(Math.round(rect.top));
      return tops.size;
    }
    return 0;
  });
}

/**
 * For a value that shares its line with siblings (`beside`): the value's box
 * against its container, and every pair among the value and its sibling
 * elements against each other. Runs INSIDE the browser through
 * `page.evaluate`, so it closes over nothing. Returns one sentence per box
 * that leaves the container by more than a pixel and per pair that overlaps
 * by more than a pixel on both axes; empty when the line holds.
 */
export function collectBesideProblems(
  rows: readonly { readonly testId: string; readonly box: string }[],
): string[] {
  const problems: string[] = [];
  for (const row of rows) {
    const value = [...document.querySelectorAll<HTMLElement>(`[data-testid="${row.testId}"]`)].find(
      (element) => element.getClientRects().length > 0,
    );
    const container = value?.closest<HTMLElement>(row.box);
    if (value === undefined || container === null || container === undefined) {
      problems.push(`${row.testId}: not drawn inside ${row.box}`);
      continue;
    }
    const outer = container.getBoundingClientRect();
    const line = [...(value.parentElement?.children ?? [])].filter(
      (element) => element.getClientRects().length > 0,
    );
    const rects = line.map((element) => element.getBoundingClientRect());
    line.forEach((element, index) => {
      const rect = rects[index];
      if (rect === undefined) return;
      const name = element === value ? row.testId : `${row.testId}'s sibling ${String(index)}`;
      if (
        rect.left < outer.left - 1 ||
        rect.right > outer.right + 1 ||
        rect.top < outer.top - 1 ||
        rect.bottom > outer.bottom + 1
      )
        problems.push(`${name}: leaves ${row.box}`);
      for (let other = index + 1; other < rects.length; other += 1) {
        const next = rects[other];
        if (next === undefined) continue;
        const wide = Math.min(rect.right, next.right) - Math.max(rect.left, next.left);
        const high = Math.min(rect.bottom, next.bottom) - Math.max(rect.top, next.top);
        if (wide > 1 && high > 1) problems.push(`${name}: overlaps sibling ${String(other)}`);
      }
    });
  }
  return problems;
}

/**
 * Read the named rows on the scene the journey has open. `record` is the id a
 * `record` row's test id ends in. The text and the viewport are put back
 * before the readings are judged, so the journey goes on from where it was.
 */
export async function expectTypedValuesFold(
  page: Page,
  ids: readonly TypedValueFoldId[],
  record = "",
): Promise<void> {
  await test.step(`typed values fold: ${ids.join(", ")}`, async () => {
    const rows = ids.map((id) => {
      const row: TypedValueFoldRow | undefined = TYPED_VALUE_FOLD_ROWS.find(
        (candidate) => candidate.id === id,
      );
      if (row === undefined) throw new Error(`no typed-value row named ${id}`);
      return { ...row, testId: row.record === true ? `${row.testId}${record}` : row.testId };
    });
    const home = page.viewportSize();
    if (home === null) throw new Error("the journey has no viewport to come back to");
    const boxes = [...new Set(rows.map((row) => row.box))];
    const sizes = rows.some((row) => row.wide === true)
      ? [PLANTED_WORD_VIEWPORT, home]
      : [PLANTED_WORD_VIEWPORT];
    const named = rows.map((row) => ({ testId: row.testId }));
    // The scene is open once every named element is drawn; nothing is pressed to get there.
    for (const row of named) await expect(page.getByTestId(row.testId).first()).toBeVisible();

    const texts = await page.evaluate(
      swapFirstText,
      named.map((row) => ({ ...row, text: null })),
    );
    let lines: number[] = [];
    let beside: string[] = [];
    const readings: { width: number; missing: string[]; wider: string[]; overflow: number }[] = [];
    try {
      await page.setViewportSize(PLANTED_WORD_VIEWPORT);
      for (const row of rows) {
        if (row.band === undefined || (await page.locator(row.box).isVisible())) continue;
        await page.getByTestId(row.band).click();
        await expect(page.locator(row.box)).toBeVisible();
      }
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      lines = await page.evaluate(plantUnbrokenWord, { rows: named, word: PLANTED_WORD });
      const besideRows = rows.filter((row) => row.beside === true);
      beside = await page.evaluate(
        collectBesideProblems,
        besideRows.map((row) => ({ testId: row.testId, box: row.box })),
      );
      // The reflow lane's reading of the same rows, the container as the vessel:
      // what it adds here is the box that clips the word.
      beside.push(
        ...plantedBesideProblems(
          besideRows.map((row) => ({ face: row.spec, testId: row.testId, beside: row.box })),
          await page.evaluate(collectPlantedSurroundings, {
            rows: besideRows.map((row) => ({ testId: row.testId, beside: row.box })),
            word: PLANTED_WORD,
          }),
        ),
      );
      for (const size of sizes) {
        await page.setViewportSize(size);
        const contents = await page.evaluate(collectBoxContents, boxes);
        readings.push({
          width: size.width,
          missing: boxes.filter((_, index) => contents.found[index] !== true),
          wider: contentWiderThanBox(contents.wider),
          overflow: pageOverflowPx(await page.evaluate(collectPageMetrics)),
        });
      }
    } finally {
      await page.evaluate(
        swapFirstText,
        named.map((row, index) => ({ ...row, text: texts[index] ?? null })),
      );
      await page.setViewportSize(home);
    }

    expect(
      plantedWordProblems(
        rows.map((row) => ({ face: row.spec, testId: row.testId })),
        lines,
      ),
      `${PLANTED_WORD_VIEWPORT.width}px, planted word: rows that did not hold`,
    ).toEqual([]);
    expect(
      beside,
      `${PLANTED_WORD_VIEWPORT.width}px, planted word: values beside others that left their container, overlap or are cut`,
    ).toEqual([]);
    for (const reading of readings) {
      const at = `${reading.width}px, planted word`;
      expect(reading.missing, `${at}: containers not on the page`).toEqual([]);
      expect(reading.wider, `${at}: content wider than its box`).toEqual([]);
      expect(
        reading.overflow,
        `${at}: page overflow px (scrollWidth - offsetWidth)`,
      ).toBeLessThanOrEqual(1);
    }
  });
}

/** One opened menu a journey has on screen. */
export interface OpenedMenuRow {
  /** The name a journey reads the row by. */
  readonly id: string;
  /** The journey that has the menu open, a file of `tests/`. */
  readonly spec: string;
  /** The `data-testid`s of the lines that take `PLANTED_WORD`; none where the menu draws no typed value of its own line. */
  readonly planted: readonly string[];
  /** The start of a `data-testid` drawn inside the menu only on the face the row means. */
  readonly face: string;
}

/**
 * The menus a journey has open where it calls `expectOpenedMenuFits`. The
 * shared `DropdownMenuContent` caps its width at the room Radix measured:
 * take the cap off and every row is red — the account menus by the planted
 * name, the revoke confirm by its own note at any address. Take
 * `wrap-anywhere` off an identity line and that line's word stays on one
 * line. Every row is read exactly once, by the journey its `spec` names.
 */
export const OPENED_MENU_ROWS = [
  {
    id: "account-menu-staff",
    spec: "org.spec.ts",
    planted: ["shell-identity-name", "shell-identity-email", "shell-identity-org"],
    face: "shell-identity-org",
  },
  {
    id: "account-menu-candidate",
    spec: "app-shell.spec.ts",
    planted: ["shell-identity-name", "shell-identity-email"],
    face: "shell-identity-name",
  },
  {
    id: "invite-revoke-menu",
    spec: "org.spec.ts",
    planted: [],
    face: "org-invite-revoke-confirm-",
  },
] as const satisfies readonly OpenedMenuRow[];

export type OpenedMenuId = (typeof OPENED_MENU_ROWS)[number]["id"];

/** What `collectOpenedMenu` reads off the page: CSS pixels from the visible page's left edge. */
export interface OpenedMenuReading {
  /** `documentElement.offsetWidth`: the visible width, without the reserved scrollbar gutter. */
  readonly viewport: number;
  /** Whether the menu holds an element whose `data-testid` starts with the row's `face`. */
  readonly face: boolean;
  /** The open menu's box; `null` when no menu is drawn. */
  readonly menu: { readonly left: number; readonly right: number } | null;
  /** Every `menuitem` and `radio` drawn inside the menu, by its text. */
  readonly items: readonly {
    readonly name: string;
    readonly left: number;
    readonly right: number;
  }[];
  /** The lines the first text of each named element is drawn on; 0 where no element carries the id. */
  readonly lines: readonly number[];
}

/**
 * Read the open menu. Runs INSIDE the browser through `page.evaluate`, so it
 * closes over nothing. The menu is the last drawn `role="menu"` — Radix
 * portals it to the end of the body.
 */
export function collectOpenedMenu(input: {
  readonly planted: readonly string[];
  readonly face: string;
}): OpenedMenuReading {
  const menus = [...document.querySelectorAll('[role="menu"]')].filter(
    (element) => element.getClientRects().length > 0,
  );
  const menu = menus[menus.length - 1];
  const sides = (element: Element) => {
    const box = element.getBoundingClientRect();
    return { left: box.left, right: box.right };
  };
  const lines = input.planted.map((testId) => {
    for (const element of menu?.querySelectorAll(`[data-testid="${testId}"]`) ?? []) {
      if (element.getClientRects().length === 0) continue;
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if ((node.textContent ?? "").trim() === "") continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const tops = new Set<number>();
        for (const rect of range.getClientRects())
          if (rect.width > 0) tops.add(Math.round(rect.top));
        return tops.size;
      }
    }
    return 0;
  });
  return {
    viewport: document.documentElement.offsetWidth,
    face: (menu?.querySelector(`[data-testid^="${input.face}"]`) ?? null) !== null,
    menu: menu === undefined ? null : sides(menu),
    items:
      menu === undefined
        ? []
        : [...menu.querySelectorAll('[role="menuitem"], [role="radio"]')]
            .filter((element) => element.getClientRects().length > 0)
            .map((element) => ({
              name: (element.textContent ?? "").trim(),
              ...sides(element),
            })),
    lines,
  };
}

/** A box may sit this far past an edge: the browser's own rounding of a fractional layout. */
const EDGE_ROUNDING_PX = 0.5;

/**
 * The readings that did not hold: the menu or an item past the visible page's
 * left or right edge, a menu with nothing to press in it, a planted line
 * that is missing or kept the word on one line.
 */
export function openedMenuProblems(
  reading: OpenedMenuReading,
  planted: readonly string[],
): string[] {
  if (reading.menu === null) return ["no opened menu on the page"];
  const problems: string[] = [];
  if (!reading.face) problems.push("the opened menu is not the face the row names");
  const past = (what: string, box: { readonly left: number; readonly right: number }) => {
    if (box.left < -EDGE_ROUNDING_PX)
      problems.push(`${what}: ${(-box.left).toFixed(1)}px past the left edge`);
    if (box.right > reading.viewport + EDGE_ROUNDING_PX)
      problems.push(`${what}: ${(box.right - reading.viewport).toFixed(1)}px past the right edge`);
  };
  past("the menu", reading.menu);
  if (reading.items.length === 0) problems.push("the menu holds no item");
  for (const item of reading.items) past(`item "${item.name}"`, item);
  planted.forEach((testId, index) => {
    const drawn = reading.lines[index] ?? 0;
    if (drawn === 0) problems.push(`${testId}: no rendered line with text in the menu`);
    else if (drawn === 1)
      problems.push(`${testId}: the word stays on one line — it is cut or widens the menu`);
  });
  return problems;
}

/** How many times the open menu is read while its place settles after the resize. */
const SETTLE_READS = 20;

/**
 * Read the menu the journey has open. The word is planted first and the
 * viewport resized after it, because the resize is what makes the popper
 * measure again; the menu is then read a frame apart until two readings in a
 * row agree, and a menu that never comes to rest is red. The text and the
 * viewport are put back before the reading is judged, and the menu is still
 * open when the journey goes on. What is read against is the visible page,
 * not the room Radix measured: a menu that runs into the gutter reserved for
 * a classic scrollbar is red.
 */
export async function expectOpenedMenuFits(
  page: Page,
  ids: readonly OpenedMenuId[],
): Promise<void> {
  await test.step(`opened menu fits: ${ids.join(", ")}`, async () => {
    for (const id of ids) {
      const row: OpenedMenuRow | undefined = OPENED_MENU_ROWS.find(
        (candidate) => candidate.id === id,
      );
      if (row === undefined) throw new Error(`no opened-menu row named ${id}`);
      const home = page.viewportSize();
      if (home === null) throw new Error("the journey has no viewport to come back to");
      const named = row.planted.map((testId) => ({ testId }));
      await expect(page.getByRole("menu")).toBeVisible();
      for (const line of named) await expect(page.getByTestId(line.testId)).toBeVisible();

      const texts = await page.evaluate(
        swapFirstText,
        named.map((line) => ({ ...line, text: PLANTED_WORD })),
      );
      let reading: OpenedMenuReading | undefined;
      let settled = false;
      try {
        await page.setViewportSize(PLANTED_WORD_VIEWPORT);
        let last = "";
        for (let read = 0; read < SETTLE_READS && !settled; read += 1) {
          reading = await page.evaluate(collectOpenedMenu, {
            planted: row.planted,
            face: row.face,
          });
          const now = JSON.stringify(reading);
          settled = now === last;
          last = now;
          await page.evaluate(
            () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
          );
        }
      } finally {
        try {
          await page.evaluate(
            swapFirstText,
            named.map((line, index) => ({ ...line, text: texts[index] ?? null })),
          );
        } finally {
          await page.setViewportSize(home);
        }
      }
      expect(
        settled,
        `${PLANTED_WORD_VIEWPORT.width}px, ${id}: the menu's place never settled`,
      ).toBe(true);
      expect(
        reading === undefined
          ? ["the menu was never read"]
          : openedMenuProblems(reading, row.planted),
        `${PLANTED_WORD_VIEWPORT.width}px, ${id}: readings that did not hold`,
      ).toEqual([]);
    }
  });
}

/** One form a journey has open. */
export interface OpenedFormRow {
  /** The name a journey reads the row by. */
  readonly id: string;
  /** The journey that has the form open, a file of `tests/`. */
  readonly spec: string;
  /** The form's container: no box inside it may hold content wider than itself. */
  readonly box: string;
  /**
   * Elements inside the form whose word is longer in another locale, with
   * that locale's catalog string: by `data-testid`, or — for a tab, which
   * wears none — by its place among the `role="tab"`s drawn inside `box`. The
   * form is read again with each string in place of the element's last text.
   */
  readonly planted?: readonly PlantedString[];
  /**
   * The form holds a tablist that shares its row with a button, by the
   * button's `data-testid`: every reading also holds the row's shape
   * (`tabRowProblems`).
   */
  readonly tabRow?: { readonly button: string };
  /**
   * Selects inside the form with an option whose word is longer in another
   * locale, by `data-testid`, with that locale's catalog string: the planted
   * readings are taken with each string in place of the option's text. The
   * option is the empty one — a select that is not drawn, or has a value
   * chosen, is red — unless the row says `chosen`: then it is the option the
   * select is showing, whatever its value, and only a select that is not
   * drawn is red.
   */
  readonly plantedOptions?: readonly PlantedOption[];
}

/** One string an opened form's row plants in a select's option. */
export interface PlantedOption {
  readonly testId: string;
  readonly text: string;
  /** Plant in the option the select is showing, not in its empty one. */
  readonly chosen?: true;
}

/** One string an opened form's row plants, and the element that takes it. */
export type PlantedString =
  | { readonly testId: string; readonly text: string }
  | { readonly tab: number; readonly text: string };

/** What `collectTabRow` reads off the page, in CSS pixels. */
export interface TabRowReading {
  /** Each drawn tab, in document order: the lines its text is on, and its box. */
  readonly tabs: readonly (TabRowBox & { readonly lines: number })[];
  /** The tablist's box; `null` when no tablist is drawn inside the form. */
  readonly tablist: TabRowBox | null;
  /** The box of the tablist's parent, the row. */
  readonly row: TabRowBox | null;
  /** The button's box; `null` when it is not drawn inside the row. */
  readonly button: TabRowBox | null;
}

/** A box's four sides, in CSS pixels from the viewport's top left. */
export interface TabRowBox {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/**
 * Read the tab row inside a form. Runs INSIDE the browser through
 * `page.evaluate`, so it closes over nothing. The row is the tablist's
 * parent; the button counts only where it is drawn inside that row.
 */
export function collectTabRow(input: {
  readonly box: string;
  readonly button: string;
}): TabRowReading {
  const sides = (element: Element) => {
    const box = element.getBoundingClientRect();
    return { left: box.left, right: box.right, top: box.top, bottom: box.bottom };
  };
  const tablist = [...document.querySelectorAll(`${input.box} [role="tablist"]`)].find(
    (element) => element.getClientRects().length > 0,
  );
  const row = tablist?.parentElement ?? null;
  const button = [...(row?.querySelectorAll(`[data-testid="${input.button}"]`) ?? [])].find(
    (element) => element.getClientRects().length > 0,
  );
  const tabs = [...(tablist?.querySelectorAll('[role="tab"]') ?? [])]
    .filter((element) => element.getClientRects().length > 0)
    .map((tab) => {
      const range = document.createRange();
      range.selectNodeContents(tab);
      const tops = new Set<number>();
      for (const rect of range.getClientRects()) if (rect.width > 0) tops.add(Math.round(rect.top));
      return { lines: tops.size, ...sides(tab) };
    });
  return {
    tabs,
    tablist: tablist === undefined ? null : sides(tablist),
    row: row === null ? null : sides(row),
    button: button === undefined ? null : sides(button),
  };
}

/** The tabs may end this far above the row's bottom: the rule's thickness and rounding. */
export const TAB_ROW_RULE_PX = 2;

/**
 * The readings of a tab row that did not hold. None names a width or says
 * whether the row has wrapped — a narrower face fits where a wider one wraps
 * — so each holds in the one-line shape and in the wrapped one: every tab's
 * word is on one line, the tabs end on the row's rule, and the button is
 * inside the row's box. Three more hold a row that got there by hiding
 * something: every tab is inside the tablist left to right (a tablist that
 * clips its tabs keeps each word on one line), the tablist is inside the row,
 * and no two of the tabs and the button are drawn over each other.
 */
export function tabRowProblems(reading: TabRowReading): string[] {
  if (reading.tablist === null || reading.row === null) return ["no tablist drawn in the form"];
  const { row, tablist, button } = reading;
  const problems: string[] = [];
  if (reading.tabs.length === 0) problems.push("the tablist draws no tab");
  const past = (what: string, of: string, side: string, by: number) => {
    if (by > EDGE_ROUNDING_PX) problems.push(`${what} is ${by.toFixed(1)}px past ${of}'s ${side}`);
  };
  const over = (a: TabRowBox, b: TabRowBox) =>
    Math.min(a.right, b.right) - Math.max(a.left, b.left) > EDGE_ROUNDING_PX &&
    Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > EDGE_ROUNDING_PX;
  reading.tabs.forEach((tab, index) => {
    if (tab.lines !== 1) problems.push(`tab ${index} draws its word on ${tab.lines} lines`);
    past(`tab ${index}`, "the tablist", "left", tablist.left - tab.left);
    past(`tab ${index}`, "the tablist", "right", tab.right - tablist.right);
    reading.tabs.slice(index + 1).forEach((next, offset) => {
      if (over(tab, next)) problems.push(`tab ${index} is drawn over tab ${index + 1 + offset}`);
    });
  });
  past("the tablist", "the row", "left", row.left - tablist.left);
  past("the tablist", "the row", "right", tablist.right - row.right);
  const lift = row.bottom - tablist.bottom;
  if (lift > TAB_ROW_RULE_PX)
    problems.push(`the tabs end ${lift.toFixed(1)}px above the row's rule`);
  else if (lift < -TAB_ROW_RULE_PX)
    problems.push(`the tabs end ${(-lift).toFixed(1)}px below the row's rule`);
  if (button === null) return [...problems, "the button is not drawn in the tab row"];
  past("the button", "the row", "left", row.left - button.left);
  past("the button", "the row", "right", button.right - row.right);
  past("the button", "the row", "top", row.top - button.top);
  past("the button", "the row", "bottom", button.bottom - row.bottom);
  reading.tabs.forEach((tab, index) => {
    if (over(button, tab)) problems.push(`the button is drawn over tab ${index}`);
  });
  return problems;
}

/** What `collectSelectTexts` reads off one drawn select, in CSS pixels. */
export interface SelectTextReading {
  /** The select's `data-testid`, else its `aria-label`, else its place in the reading. */
  readonly name: string;
  /** The select's text box: its width less its borders and its left and right padding. */
  readonly box: number;
  /** The option whose text is widest. */
  readonly text: string;
  /** That text laid out in the select's font, the gap after its last letter included. */
  readonly width: number;
  /** The gap the select's letter spacing puts after a letter; 0 where it is `normal`. */
  readonly trailing: number;
  /**
   * Only on a select whose own style lets its text wrap (D-332): each option
   * one line of the text box cannot hold, read while the select shows it.
   */
  readonly folded?: readonly FoldedOptionReading[];
}

/** One option a folding select cannot hold on one line, in CSS pixels. */
export interface FoldedOptionReading {
  readonly text: string;
  /** The height of that text folded in a box as wide as the select's text box, in its type. */
  readonly needs: number;
  /** The height the select gives its text while it shows that option: its own, less borders and padding. */
  readonly has: number;
  /** The width the folded text's widest line takes, the gap after its last letter not counted: past the text box where a word did not break. */
  readonly widest: number;
}

/**
 * Read every select drawn inside the named containers. Runs INSIDE the
 * browser through `page.evaluate`, so it closes over nothing. A select clips
 * the option it shows without its `scrollWidth` growing, so each option's
 * text is laid out in a probe that wears the select's computed font, size,
 * letter and word spacing, and the probe is measured; the probe is taken off
 * the page before the reading returns. Every option is read, not only the one
 * shown: any of them is what the select draws once it is chosen.
 *
 * A select whose computed `white-space` lets text wrap is a folding one
 * (D-332), and one line is not what it promises. Each of its options that one
 * line cannot hold is shown in the select — `selectedIndex` is moved and put
 * back, which fires no event and leaves the form's own state alone — and two
 * heights are read: the one the select gives its text, and the one the same
 * text takes folded in a probe as wide as the text box, in the select's type
 * and line height. Both are laid out in the same face, so the comparison
 * does not depend on which face the machine has.
 */
export function collectSelectTexts(boxes: readonly string[]): SelectTextReading[] {
  const px = (value: string) => Number.parseFloat(value) || 0;
  const seen = new Set<Element>();
  const readings: SelectTextReading[] = [];
  for (const box of boxes) {
    for (const select of document.querySelectorAll<HTMLSelectElement>(`${box} select`)) {
      if (seen.has(select) || select.getClientRects().length === 0) continue;
      seen.add(select);
      const style = getComputedStyle(select);
      const probe = document.createElement("span");
      probe.style.cssText =
        "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:pre";
      probe.style.fontFamily = style.fontFamily;
      probe.style.fontSize = style.fontSize;
      probe.style.fontWeight = style.fontWeight;
      probe.style.fontStyle = style.fontStyle;
      probe.style.fontStretch = style.fontStretch;
      probe.style.fontVariant = style.fontVariant;
      probe.style.fontFeatureSettings = style.fontFeatureSettings;
      probe.style.fontKerning = style.fontKerning;
      probe.style.letterSpacing = style.letterSpacing;
      probe.style.wordSpacing = style.wordSpacing;
      probe.style.textTransform = style.textTransform;
      document.body.append(probe);
      const box =
        select.getBoundingClientRect().width -
        px(style.borderLeftWidth) -
        px(style.borderRightWidth) -
        px(style.paddingLeft) -
        px(style.paddingRight);
      const trailing = px(style.letterSpacing);
      let text = "";
      let width = 0;
      const long: number[] = [];
      [...select.options].forEach((option, index) => {
        probe.textContent = option.label;
        const laid = probe.getBoundingClientRect().width;
        if (laid > width) {
          width = laid;
          text = option.label;
        }
        // A line breaks with the gap after its last letter counted, so that gap is not taken off here.
        if (laid > box) long.push(index);
      });
      // `white-space` reads empty where its two halves have no shorthand; the wrapping half is asked first.
      const wrapping = style.getPropertyValue("text-wrap-mode");
      const folds =
        wrapping === "" ? !["nowrap", "pre"].includes(style.whiteSpace) : wrapping === "wrap";
      const folded: FoldedOptionReading[] = [];
      if (folds) {
        // The probe becomes the select's text box: its width, its wrapping, its lines.
        probe.style.display = "block";
        probe.style.boxSizing = "content-box";
        probe.style.width = `${box}px`;
        probe.style.whiteSpace = style.whiteSpace;
        probe.style.overflowWrap = style.overflowWrap;
        probe.style.wordBreak = style.wordBreak;
        probe.style.lineBreak = style.lineBreak;
        probe.style.hyphens = style.hyphens;
        probe.style.lineHeight = style.lineHeight;
        const shown = select.selectedIndex;
        try {
          for (const index of long) {
            const label = select.options[index]?.label ?? "";
            select.selectedIndex = index;
            probe.textContent = label;
            const now = getComputedStyle(select);
            // Where the folded text ends on its widest line: `scrollWidth` would round it.
            const laid = document.createRange();
            laid.selectNodeContents(probe);
            const left = probe.getBoundingClientRect().left;
            let widest = 0;
            for (const rect of laid.getClientRects()) widest = Math.max(widest, rect.right - left);
            folded.push({
              text: label,
              needs: probe.getBoundingClientRect().height,
              has:
                select.getBoundingClientRect().height -
                px(now.borderTopWidth) -
                px(now.borderBottomWidth) -
                px(now.paddingTop) -
                px(now.paddingBottom),
              widest: widest - trailing,
            });
          }
        } finally {
          select.selectedIndex = shown;
        }
      }
      probe.remove();
      readings.push({
        name:
          select.getAttribute("data-testid") ??
          select.getAttribute("aria-label") ??
          `select ${readings.length}`,
        box,
        text,
        width,
        trailing,
        ...(folds ? { folded } : {}),
      });
    }
  }
  return readings;
}

/**
 * Selects whose cut is a known fact the reading does not hold yet. A name
 * leaves this list when its select is given room; none is added to make a
 * red go away without that fact being written down where the list is pinned.
 */
export const HELD_SELECT_TEXTS: readonly string[] = [];

/**
 * The selects that do not draw every option whole. A select that keeps its
 * text on one line: its widest option does not fit its text box. The gap
 * after the last letter draws nothing, so it is not counted. A folding select
 * (D-332) is not held to one line: each option one line cannot hold is named
 * when the select, showing it, is not as high as the folded text, or when a
 * word in it is wider than the text box. What it does not see: a select that
 * keeps the platform's own arrow inside its text box (the arrow's width is
 * read as room), an engine that draws a select's text in another face than
 * the one it reports or that folds it at other places than a plain block
 * does, and the selects named in `held`.
 */
export function selectTextProblems(
  readings: readonly SelectTextReading[],
  held: readonly string[] = HELD_SELECT_TEXTS,
): string[] {
  return readings.flatMap((reading) => {
    if (held.includes(reading.name)) return [];
    if (reading.folded !== undefined)
      return reading.folded.flatMap((option) => {
        const short = option.needs - option.has;
        const wide = option.widest - reading.box;
        return [
          ...(short > EDGE_ROUNDING_PX
            ? [
                `${reading.name}: "${option.text}" folds to ${option.needs.toFixed(1)}px of lines, ${short.toFixed(1)}px more than the select gives its text (${option.has.toFixed(1)}px)`,
              ]
            : []),
          ...(wide > EDGE_ROUNDING_PX
            ? [
                `${reading.name}: "${option.text}" holds a word ${wide.toFixed(1)}px wider than the select's text box (${reading.box.toFixed(1)}px)`,
              ]
            : []),
        ];
      });
    const over = reading.width - reading.trailing - reading.box;
    return over > EDGE_ROUNDING_PX
      ? [
          `${reading.name}: "${reading.text}" is ${over.toFixed(1)}px wider than the select's text box (${reading.box.toFixed(1)}px)`,
        ]
      : [];
  });
}

/**
 * Read, and optionally rewrite, the text of one option of each named select:
 * its empty option — the one drawn while nothing is chosen — or, for a row
 * that says `chosen`, the option it is showing. Runs INSIDE the browser
 * through `page.evaluate`. Returns each text as it was, `null` where no drawn
 * select carries the id or — for an empty-option row — it has a value chosen
 * or holds no empty option; a row whose `text` is `null` is read and left
 * alone. Which option a select shows is not changed.
 */
export function swapOptionText(
  rows: readonly {
    readonly testId: string;
    readonly text: string | null;
    readonly chosen?: true;
  }[],
): (string | null)[] {
  return rows.map((row) => {
    // The id is compared, not spliced into a selector: no row can throw after an earlier one was rewritten.
    for (const select of document.querySelectorAll<HTMLSelectElement>("select")) {
      if (select.getAttribute("data-testid") !== row.testId) continue;
      if (select.getClientRects().length === 0) continue;
      if (row.chosen !== true && select.value !== "") continue;
      const option =
        row.chosen === true
          ? select.options[select.selectedIndex]
          : [...select.options].find((candidate) => candidate.value === "");
      if (option === undefined) continue;
      const was = option.textContent ?? "";
      if (row.text !== null) option.textContent = row.text;
      return was;
    }
    return null;
  });
}

/**
 * The forms a journey has open where it calls `expectOpenedFormFits`. The
 * work-history form holds the start and end year/month pairs, which are 3px
 * wider than the form's inner box at 320: let the year select refuse to give
 * way, or let the box around a label and its pair take its content's width,
 * and the row is red. It also holds the "Achievements" label and the
 * "✦ Polish" button on one row, which in English is wider than the form's
 * inner box at 320 (8px, 38px under the text-spacing override). The test
 * inserts both English strings to exercise the width limit. Let
 * that row stop wrapping and the planted readings are red: the row is wider
 * than its box, or, where the label was let shrink instead, its string is
 * drawn on two lines (D-324). What the readings do not see: a row that clips
 * what runs past it, a button whose mark and word are stacked (the word is
 * still one line), and the two ids worn by other elements. The education
 * form draws the same year/month components and is read as drawn, with no
 * string planted in them; the award form is not read.
 *
 * The month select of those pairs takes its width from its longest option
 * and is never under 80px, and the year gives way only down to its own
 * longest option; a pair that still does not fit moves its month to the line
 * below (D-328). In English the empty month reads "Month", which an 80px
 * select cut to "Mont". To check this boundary, the English
 * catalog's "Year" and "Month" are planted in the four selects' empty
 * options. Hold the month to 80px again and the planted readings are red by
 * the month's text; let the year give way without a floor and they are red by
 * the year's; stop the pair wrapping and they are red by content wider than
 * its box. What the select reading does not see: the award form, an option
 * of any other select in a locale the journey does not run in, and an engine
 * other than Chromium.
 *
 * The employment select, and the education form's degree select, fold a
 * chosen option one line cannot hold inside themselves (D-332). The test
 * plants a long English option in each: in the option the
 * employment select is showing (the form opens with a value chosen and has no
 * empty option), and in the degree select's empty option. Take the folding
 * off either select and its planted readings are red by a text wider than
 * the text box; keep the wrapping and pin the height and they are red by a
 * select lower than its folded text. The education form is read where the
 * journey already has it open beside the work form.
 *
 * The company introduction's form holds the editor's "Write" and "Preview"
 * tabs and the "✦ Polish" button on one row, which in English is wider than
 * the form's inner box at 320 (33px, 66px under the text-spacing override),
 * and in Japanese squeezed the tabs until each word folded: the row wraps in
 * reverse, so the button moves whole to a line above the tabs and the tabs
 * stay on the rule (D-326). The test also inserts all three English
 * strings. Without wrapping, both the original and the replacement
 * text overflow the row. Let it wrap the plain way and the tabs end a
 * line above the rule; let the tabs fold inside a word to fit and a tab is on
 * two lines; let the tablist clip the tabs it has no room for and a tab runs
 * past the tablist; lay the button over the tabs and it is named. What the
 * row's readings do not see: which end of its line the button sits at,
 * whether the row has wrapped at all, and a tab whose own box clips its word
 * (`truncate` on the tab). A planted element missing from the page is red by
 * the reading's own build; no run has exercised that red.
 *
 * Every row is read exactly once, by the journey its `spec` names.
 */
export const OPENED_FORM_ROWS = [
  {
    id: "work-form",
    spec: "profile.spec.ts",
    box: '[data-testid="work-form"]',
    planted: [
      { testId: "work-form-achievements-label", text: enProfile.editor.field.achievements },
      { testId: "work-form-beautify", text: enRewrite.button },
    ],
    plantedOptions: [
      { testId: "work-form-start-year", text: enProfile.editor.period.yearPlaceholder },
      { testId: "work-form-start-month", text: enProfile.editor.period.monthPlaceholder },
      { testId: "work-form-end-year", text: enProfile.editor.period.yearPlaceholder },
      { testId: "work-form-end-month", text: enProfile.editor.period.monthPlaceholder },
      { testId: "work-form-employment", text: enProfile.employmentType.temporary, chosen: true },
    ],
  },
  {
    id: "education-form",
    spec: "profile.spec.ts",
    box: '[data-testid="education-form"]',
    plantedOptions: [
      { testId: "education-form-study-type", text: enProfile.editor.studyType.kosen },
    ],
  },
  {
    id: "company-intro-form",
    spec: "org-settings.spec.ts",
    box: '[data-testid="company-intro-form"]',
    planted: [
      { tab: 0, text: enCommon.mdEditor.write },
      { tab: 1, text: enCommon.mdEditor.preview },
      { testId: "company-intro-rewrite-beautify", text: enRewrite.button },
    ],
    tabRow: { button: "company-intro-rewrite-beautify" },
  },
] as const satisfies readonly OpenedFormRow[];

export type OpenedFormId = (typeof OPENED_FORM_ROWS)[number]["id"];

/**
 * Read the forms the journey has open, at the lane's narrowest stop: first as
 * drawn, then — for a row that names `planted` strings — with those strings in
 * place, with plain text spacing and under the WCAG 1.4.12 override; a
 * planted string must also be drawn, on one line, and a row's tab row holds
 * its shape in every reading. Every reading also holds every select drawn
 * inside the forms: no option's text is wider than the select's text box,
 * or — for a select that folds its text — the select is as high as each
 * option it cannot hold on one line. Nothing
 * is pressed; the strings, the override and the viewport are put back before
 * the readings are judged, so the journey goes on from where it was. It
 * watches 320, the journey's locale plus the planted strings, and a window
 * whose scrollbar gutter takes width; the text-spacing override is read only
 * with the strings planted.
 */
export async function expectOpenedFormFits(
  page: Page,
  ids: readonly OpenedFormId[],
): Promise<void> {
  await test.step(`opened form fits: ${ids.join(", ")}`, async () => {
    const rows = ids.map((id) => {
      const row: OpenedFormRow | undefined = OPENED_FORM_ROWS.find(
        (candidate) => candidate.id === id,
      );
      if (row === undefined) throw new Error(`no opened-form row named ${id}`);
      return row;
    });
    const home = page.viewportSize();
    if (home === null) throw new Error("the journey has no viewport to come back to");
    const boxes = rows.map((row) => row.box);
    for (const box of boxes) await expect(page.locator(box)).toBeVisible();

    const planted = rows.flatMap((row: OpenedFormRow) =>
      (row.planted ?? []).map((plant) =>
        "tab" in plant
          ? {
              name: `tab ${plant.tab} of ${row.id}`,
              selector: `${row.box} [role="tab"]`,
              nth: plant.tab,
              text: plant.text,
            }
          : {
              name: plant.testId,
              selector: `[data-testid="${plant.testId}"]`,
              nth: 0,
              text: plant.text,
            },
      ),
    );
    const tabRows = rows.flatMap((row: OpenedFormRow) =>
      row.tabRow === undefined ? [] : [{ id: row.id, box: row.box, button: row.tabRow.button }],
    );
    const options: readonly PlantedOption[] = rows.flatMap(
      (row: OpenedFormRow) => row.plantedOptions ?? [],
    );
    const read = async (shape: string, strings: typeof planted = []) => {
      const contents = await page.evaluate(collectBoxContents, boxes);
      const selects = await page.evaluate(collectSelectTexts, boxes);
      const lines = await page.evaluate(lastTextLines, strings);
      const shapes: string[] = [];
      for (const tabRow of tabRows) {
        const reading = await page.evaluate(collectTabRow, tabRow);
        shapes.push(...tabRowProblems(reading).map((problem) => `${tabRow.id}: ${problem}`));
      }
      return {
        shape,
        missing: boxes.filter((_, index) => contents.found[index] !== true),
        wider: contentWiderThanBox(contents.wider),
        overflow: pageOverflowPx(await page.evaluate(collectPageMetrics)),
        // A planted string is drawn, and on one line: a label or a button
        // that folds inside a word to fit is not a row that fits.
        folded: [
          ...strings.flatMap((row, index) =>
            lines[index] === 1 ? [] : [`${row.name} draws its string on ${lines[index]} lines`],
          ),
          ...shapes,
        ],
        cut: [
          ...selectTextProblems(selects),
          // A planted select the reading did not collect was planted for nothing.
          ...(strings === planted ? options : [])
            .filter((row) => !selects.some((select) => select.name === row.testId))
            .map((row) => `${row.testId}: planted, but not among the selects read inside the form`),
        ],
      };
    };
    const readings: Awaited<ReturnType<typeof read>>[] = [];
    let unplanted: string[] = [];
    try {
      await page.setViewportSize(PLANTED_WORD_VIEWPORT);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      readings.push(await read("as drawn"));
      if (planted.length > 0 || options.length > 0) {
        let texts: (string | null)[] = [];
        let optionTexts: (string | null)[] = [];
        try {
          texts = await page.evaluate(swapLastText, planted);
          optionTexts = await page.evaluate(swapOptionText, options);
          unplanted = [
            ...planted
              .filter((_, index) => texts[index] === null)
              .map((row) => `planted element not on the page: ${row.name}`),
            ...options
              .filter((_, index) => optionTexts[index] === null)
              .map((row) =>
                "chosen" in row
                  ? `planted select not on the page: ${row.testId}`
                  : `planted select not on the page, or with a value chosen: ${row.testId}`,
              ),
          ];
          readings.push(await read("planted strings", planted));
          const spacing = await page.addStyleTag({ content: TEXT_SPACING_CSS });
          try {
            readings.push(await read("planted strings, text spacing", planted));
          } finally {
            await spacing.evaluate((style) => (style as HTMLStyleElement).remove());
          }
        } finally {
          try {
            const left = await page.evaluate(
              swapOptionText,
              options.map((row, index) => ({ ...row, text: optionTexts[index] ?? null })),
            );
            const back = await page.evaluate(
              swapOptionText,
              options.map((row) => ({ ...row, text: null })),
            );
            // The readings were of the planted string only if it was still
            // there, and the journey goes on in its own locale only if the
            // option's own text is back.
            options.forEach((row, index) => {
              if (optionTexts[index] === null) return;
              if (left[index] !== row.text)
                unplanted.push(`${row.testId} did not hold its planted option to the end`);
              if (back[index] !== optionTexts[index])
                unplanted.push(`${row.testId} did not get its own option text back`);
            });
          } finally {
            // Last planted, first put back: a row whose elements nest still gets its own text.
            await page.evaluate(
              swapLastText,
              planted.map((row, index) => ({ ...row, text: texts[index] ?? null })).reverse(),
            );
          }
        }
      }
    } finally {
      await page.setViewportSize(home);
    }

    // Every reading is judged before any is reported, so one red names all of them.
    const problems = [
      ...unplanted,
      ...readings.flatMap((reading) => [
        ...reading.missing.map((box) => `${reading.shape}: container not on the page: ${box}`),
        ...reading.wider.map((wider) => `${reading.shape}: content wider than its box: ${wider}`),
        ...reading.folded.map((folded) => `${reading.shape}: ${folded}`),
        ...reading.cut.map((cut) => `${reading.shape}: select text cut: ${cut}`),
        ...(reading.overflow > 1
          ? [`${reading.shape}: page overflow ${reading.overflow}px (scrollWidth - offsetWidth)`]
          : []),
      ]),
    ];
    expect(
      problems,
      `${PLANTED_WORD_VIEWPORT.width}px, opened form: readings that did not hold`,
    ).toEqual([]);
  });
}

/** One count sentence drawn beside another value, on a scene a journey opens. */
export interface CountSentenceRow {
  /** The name a journey reads the row by. */
  readonly id: string;
  /** The journey that has the scene open, a file of `tests/`. */
  readonly spec: string;
  /** The start of the `data-testid` of the value the sentence stands beside; it ends in the record's id. */
  readonly beside: string;
  /** The start of the `data-testid` of the sentence's element; it ends in the record's id. */
  readonly sentence: string;
  /** The `data-testid` of the band the place is folded behind at 320, pressed once when the place is not drawn. */
  readonly band: string;
  /** The place's container: no box inside it may hold content wider than itself. */
  readonly box: string;
  /** What is planted: the value beside, then the sentence up to its count and from its count on. */
  readonly plant: { readonly beside: string; readonly lead: string; readonly count: string };
}

/**
 * The count sentences a journey reads where it calls
 * `expectCountSentenceWhole`. The shelf tag draws its sentence as two parts
 * that each stay on one line, with one place to fold between them, in a tag
 * that wraps (D-325). Let the count's part fold and the count leaves its unit;
 * take the place to fold away and the sentence is wider than the tag; stop the
 * tag wrapping and both happen at once. What is planted is English, the
 * longest of the four catalogues — `typed-value-fold.test.ts` holds the two
 * strings to the catalogue. Every row is read exactly once, by the journey its
 * `spec` names.
 */
export const COUNT_SENTENCE_ROWS = [
  {
    id: "shelf-tag-shared-count",
    spec: "import.spec.ts",
    beside: "material-disclosure-",
    sentence: "material-shared-",
    band: "import-drawer-toggle",
    box: '[data-testid="import-tray"]',
    plant: {
      beside: enProfile.materials.policy.on_interview_passed,
      lead: "· Permission for ",
      count: "11 companies",
    },
  },
] as const satisfies readonly CountSentenceRow[];

export type CountSentenceId = (typeof COUNT_SENTENCE_ROWS)[number]["id"];

/**
 * Read, and optionally rewrite, the texts of one count sentence and the value
 * beside it: the value's first non-blank text, then every non-blank text of
 * the sentence in order. Runs INSIDE the browser through `page.evaluate`, so
 * it closes over nothing. Returns the texts as they were; nothing is written
 * unless `texts` holds exactly one text per node found.
 */
export function swapCountSentence(input: {
  readonly beside: string;
  readonly sentence: string;
  readonly texts: readonly string[] | null;
}): string[] {
  const textsOf = (testId: string, all: boolean): Text[] => {
    const nodes: Text[] = [];
    for (const element of document.querySelectorAll(`[data-testid="${testId}"]`)) {
      if (element.getClientRects().length === 0) continue;
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if ((node.textContent ?? "").trim() === "") continue;
        nodes.push(node as Text);
        if (!all) break;
      }
      break;
    }
    return nodes;
  };
  const nodes = [...textsOf(input.beside, false), ...textsOf(input.sentence, true)];
  const were = nodes.map((node) => node.textContent ?? "");
  if (input.texts !== null && input.texts.length === nodes.length) {
    nodes.forEach((node, index) => {
      node.textContent = input.texts?.[index] ?? "";
    });
  }
  return were;
}

/** What `collectCountSentence` reads off the page. */
export interface CountSentenceReading {
  /** The sentence as the element holds it; `null` when no rendered element carries the id. */
  readonly text: string | null;
  /** The lines the sentence is drawn on, from its first digit to its end; 0 when it holds no digit. */
  readonly countLines: number;
}

/**
 * Read where the count and its unit are drawn: the lines under the stretch
 * from the sentence's first digit to its end, whatever elements hold it. Runs
 * INSIDE the browser through `page.evaluate`, so it closes over nothing.
 */
export function collectCountSentence(testId: string): CountSentenceReading {
  for (const element of document.querySelectorAll(`[data-testid="${testId}"]`)) {
    if (element.getClientRects().length === 0) continue;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    let last: Node | null = null;
    const range = document.createRange();
    let started = false;
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const digit = (node.textContent ?? "").search(/\p{Nd}/u);
      if (!started && digit >= 0) {
        range.setStart(node, digit);
        started = true;
      }
      last = node;
    }
    const tops = new Set<number>();
    if (started && last !== null) {
      range.setEnd(last, (last.textContent ?? "").length);
      for (const rect of range.getClientRects()) if (rect.width > 0) tops.add(Math.round(rect.top));
    }
    return { text: element.textContent ?? "", countLines: tops.size };
  }
  return { text: null, countLines: 0 };
}

/** The readings that did not hold: the planted sentence is not what is drawn, or its count and unit are apart. */
export function countSentenceProblems(
  reading: CountSentenceReading,
  plant: CountSentenceRow["plant"],
): string[] {
  if (reading.text === null) return ["no rendered count sentence on the page"];
  if (reading.text !== `${plant.lead}${plant.count}`)
    return [`the sentence drawn is “${reading.text}”, not the planted one`];
  if (reading.countLines === 0) return ["the sentence holds no count"];
  if (reading.countLines > 1)
    return [`“${plant.count}” is drawn on ${reading.countLines} lines — the count left its unit`];
  return [];
}

/**
 * Read the count sentences the journey has on its page, at the lane's
 * narrowest stop. `record` is the id the row's test ids end in. The place is
 * folded behind a band at that width, so the band is pressed once; then the
 * row's sentences are planted and read, and the text and the viewport are put
 * back before the readings are judged. It watches 320, plain text spacing, one
 * count, and a window whose scrollbar gutter takes width; the other three
 * catalogues' sentences are shorter and are not planted.
 */
export async function expectCountSentenceWhole(
  page: Page,
  ids: readonly CountSentenceId[],
  record: string,
): Promise<void> {
  await test.step(`count sentence stays whole: ${ids.join(", ")}`, async () => {
    for (const id of ids) {
      const row: CountSentenceRow | undefined = COUNT_SENTENCE_ROWS.find(
        (candidate) => candidate.id === id,
      );
      if (row === undefined) throw new Error(`no count-sentence row named ${id}`);
      const home = page.viewportSize();
      if (home === null) throw new Error("the journey has no viewport to come back to");
      const named = { beside: `${row.beside}${record}`, sentence: `${row.sentence}${record}` };
      const plant = [row.plant.beside, row.plant.lead, row.plant.count];

      let were: string[] = [];
      let reading: CountSentenceReading | undefined;
      let boxes: { missing: boolean; wider: string[]; overflow: number } | undefined;
      try {
        await page.setViewportSize(PLANTED_WORD_VIEWPORT);
        if (!(await page.locator(row.box).isVisible())) await page.getByTestId(row.band).click();
        // The sentence is drawn only for a record that holds a count.
        await expect(page.getByTestId(named.sentence)).toBeVisible();
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        were = await page.evaluate(swapCountSentence, { ...named, texts: plant });
        reading = await page.evaluate(collectCountSentence, named.sentence);
        const contents = await page.evaluate(collectBoxContents, [row.box]);
        boxes = {
          missing: contents.found[0] !== true,
          wider: contentWiderThanBox(contents.wider),
          overflow: pageOverflowPx(await page.evaluate(collectPageMetrics)),
        };
      } finally {
        try {
          if (were.length === plant.length)
            await page.evaluate(swapCountSentence, { ...named, texts: were });
        } finally {
          await page.setViewportSize(home);
        }
      }

      // Soft, so one run names every reading that did not hold.
      const at = `${PLANTED_WORD_VIEWPORT.width}px, ${id}`;
      expect
        .soft(
          reading === undefined
            ? ["the sentence was never read"]
            : countSentenceProblems(reading, row.plant),
          `${at}: readings that did not hold`,
        )
        .toEqual([]);
      expect.soft(boxes?.missing, `${at}: the container is not on the page`).toBe(false);
      expect.soft(boxes?.wider, `${at}: content wider than its box`).toEqual([]);
      expect(
        boxes?.overflow,
        `${at}: page overflow px (scrollWidth - offsetWidth)`,
      ).toBeLessThanOrEqual(1);
    }
  });
}

/** One tag that draws a catalogue sentence beside a value, on a scene a journey opens. */
export interface CatalogueTagRow {
  /** The name a journey reads the row by. */
  readonly id: string;
  /** The journey that has the scene open, a file of `tests/`. */
  readonly spec: string;
  /** The `data-testid` of the tag; its parent is the row it must stay inside. */
  readonly tag: string;
  /** The place's container: no box inside it may hold content wider than itself. */
  readonly box: string;
  /** The sentence planted in the tag. */
  readonly plant: string;
}

/**
 * The catalogue tags a journey reads where it calls
 * `expectCatalogueTagFolds`. The tag of a declared material the pair has not
 * reached says when it will be asked for; it folds between words once it
 * alone is wider than its row (D-348). Hold it to one line again, or let it
 * grow past its row, and the planted sentence leaves the row and the page
 * overflows. What is planted is English, the longest of the four catalogues —
 * `typed-value-fold.test.ts` holds the string to the catalogue. Every row is
 * read exactly once, by the journey its `spec` names.
 */
export const CATALOGUE_TAG_ROWS = [
  {
    id: "room-declaration-planned-tag",
    spec: "staff-form-validation-locale.spec.ts",
    tag: "room-material-declaration-planned",
    box: '[data-testid="room-material-requests"]',
    plant: enMaterialRequests.declaration.scheduledChip.replace(
      "{stage}",
      enMaterialRequests.stage.interview_passed,
    ),
  },
] as const satisfies readonly CatalogueTagRow[];

export type CatalogueTagId = (typeof CATALOGUE_TAG_ROWS)[number]["id"];

/** What `collectTagInRow` reads off the page, in CSS pixels. */
export interface TagInRowReading {
  /** The tag's text as drawn; `null` when no rendered element carries the id. */
  readonly text: string | null;
  readonly tag: { readonly left: number; readonly right: number };
  readonly row: { readonly left: number; readonly right: number };
}

/**
 * Read a tag's box and the box of the row that holds it (its parent). Runs
 * INSIDE the browser through `page.evaluate`, so it closes over nothing.
 */
export function collectTagInRow(testId: string): TagInRowReading {
  for (const element of document.querySelectorAll(`[data-testid="${testId}"]`)) {
    if (element.getClientRects().length === 0 || element.parentElement === null) continue;
    const tag = element.getBoundingClientRect();
    const row = element.parentElement.getBoundingClientRect();
    return {
      text: element.textContent ?? "",
      tag: { left: tag.left, right: tag.right },
      row: { left: row.left, right: row.right },
    };
  }
  return { text: null, tag: { left: 0, right: 0 }, row: { left: 0, right: 0 } };
}

/** The readings that did not hold: the planted sentence is not what is drawn, or the tag leaves its row. */
export function tagInRowProblems(reading: TagInRowReading, plant: string): string[] {
  if (reading.text === null) return ["no rendered tag on the page"];
  if (reading.text !== plant) return [`the tag draws “${reading.text}”, not the planted sentence`];
  const past = Math.max(reading.row.left - reading.tag.left, reading.tag.right - reading.row.right);
  return past > 1 ? [`the tag runs ${String(Math.round(past))}px past its row`] : [];
}

/**
 * Read the catalogue tags the journey has on its page, at the lane's
 * narrowest stop: the row's sentence is planted and read twice, with plain
 * text spacing and with the WCAG 1.4.12 override, and the text and the
 * viewport are put back before the readings are judged. Never red on a tag
 * that folds, whatever the font; a tag held to one line is red wherever the
 * planted sentence is wider than the row. It watches 320 and one tag; the
 * other three catalogues' sentences are shorter and are not planted.
 */
export async function expectCatalogueTagFolds(
  page: Page,
  ids: readonly CatalogueTagId[],
): Promise<void> {
  await test.step(`catalogue tag folds: ${ids.join(", ")}`, async () => {
    for (const id of ids) {
      const row: CatalogueTagRow | undefined = CATALOGUE_TAG_ROWS.find(
        (candidate) => candidate.id === id,
      );
      if (row === undefined) throw new Error(`no catalogue-tag row named ${id}`);
      const home = page.viewportSize();
      if (home === null) throw new Error("the journey has no viewport to come back to");
      await expect(page.getByTestId(row.tag).first()).toBeVisible();

      const read = async (shape: string) => {
        const contents = await page.evaluate(collectBoxContents, [row.box]);
        return {
          shape,
          tag: tagInRowProblems(await page.evaluate(collectTagInRow, row.tag), row.plant),
          missing: contents.found[0] !== true,
          wider: contentWiderThanBox(contents.wider),
          overflow: pageOverflowPx(await page.evaluate(collectPageMetrics)),
        };
      };
      const readings: Awaited<ReturnType<typeof read>>[] = [];
      let were: (string | null)[] = [];
      try {
        await page.setViewportSize(PLANTED_WORD_VIEWPORT);
        await page.evaluate(() => document.fonts.ready.then(() => undefined));
        were = await page.evaluate(swapFirstText, [{ testId: row.tag, text: row.plant }]);
        readings.push(await read("plain text spacing"));
        const spacing = await page.addStyleTag({ content: TEXT_SPACING_CSS });
        try {
          readings.push(await read("text spacing"));
        } finally {
          await spacing.evaluate((style) => (style as HTMLStyleElement).remove());
        }
      } finally {
        try {
          const text = were[0];
          if (typeof text === "string")
            await page.evaluate(swapFirstText, [{ testId: row.tag, text }]);
        } finally {
          await page.setViewportSize(home);
        }
      }

      expect(readings.length, `${id}: both readings were taken`).toBe(2);
      // Soft, so one run names every reading that did not hold.
      for (const reading of readings) {
        const at = `${PLANTED_WORD_VIEWPORT.width}px, ${id}, ${reading.shape}`;
        expect.soft(reading.tag, `${at}: readings that did not hold`).toEqual([]);
        expect.soft(reading.missing, `${at}: the container is not on the page`).toBe(false);
        expect.soft(reading.wider, `${at}: content wider than its box`).toEqual([]);
        expect
          .soft(reading.overflow, `${at}: page overflow px (scrollWidth - offsetWidth)`)
          .toBeLessThanOrEqual(1);
      }
    }
  });
}

/** The name the journeys call for a catalogue tag, pinned for the judge below. */
export const CATALOGUE_TAG_CALL_NAME = "expectCatalogueTagFolds";

/** The name the journeys call for a count sentence, pinned for the judge below. */
export const COUNT_SENTENCE_CALL_NAME = "expectCountSentenceWhole";

/** The name the journeys call for an opened form, pinned for the judge below. */
export const OPENED_FORM_CALL_NAME = "expectOpenedFormFits";

/** The name the journeys call for an opened menu, pinned for the judge below. */
export const OPENED_MENU_CALL_NAME = "expectOpenedMenuFits";

/** The name the journeys call, pinned here so the judge below reads the same word. */
const CALL_NAME = "expectTypedValuesFold";

/**
 * `await call(...);` as a statement directly in the body of the callback handed
 * to `test(...)` — or directly in the `try` block of a `try … finally` that is
 * itself such a statement: a journey that removes the record it made in
 * `finally` keeps its readings in the `try`, and that block runs as the body
 * does. A `try` that has a `catch` is not counted — a reading that failed or
 * never ran inside it leaves the test green — and neither is a call inside a
 * `catch` or a `finally`.
 */
function runsInJourney(call: ts.CallExpression): boolean {
  const awaited = call.parent;
  if (!ts.isAwaitExpression(awaited)) return false;
  const statement = awaited.parent;
  if (!ts.isExpressionStatement(statement)) return false;
  const block = statement.parent;
  if (!ts.isBlock(block)) return false;
  const guarded = block.parent;
  const body =
    ts.isTryStatement(guarded) &&
    guarded.tryBlock === block &&
    guarded.catchClause === undefined &&
    guarded.finallyBlock !== undefined
      ? guarded.parent
      : block;
  if (!ts.isBlock(body)) return false;
  const callback = body.parent;
  if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) return false;
  const journey = callback.parent;
  return (
    ts.isCallExpression(journey) &&
    ts.isIdentifier(journey.expression) &&
    journey.expression.text === "test" &&
    journey.arguments.includes(callback)
  );
}

/**
 * Whether the journeys still read the table, judged offline over the spec
 * files' text: every row is read exactly once, by a call in the file its
 * `spec` names, and no call names a row that is not in the table or hands the
 * ids in any form but a list of string literals. Each file is read with the
 * TypeScript parser, so a call in a comment or a string is not a call. A call
 * counts only where a journey runs it: an awaited statement directly in the
 * body of a `test(...)` or in the `try` block of a `try … finally` (with no
 * `catch`) that is one — not under `test.skip` or `test.fixme`, a branch, a
 * loop, a `catch`, a `finally` or a function of its own. What this cannot see: a journey that skips
 * itself from inside its body, and a local binding that shadows the name.
 * `callName` is the reading the rows belong to: the typed values' by default,
 * `OPENED_MENU_CALL_NAME` for the opened menus' table,
 * `OPENED_FORM_CALL_NAME` for the opened forms', `COUNT_SENTENCE_CALL_NAME`
 * for the count sentences' and `CATALOGUE_TAG_CALL_NAME` for the catalogue
 * tags'.
 */
export function typedValueFoldCallProblems(
  rows: readonly Pick<TypedValueFoldRow, "id" | "spec">[],
  files: readonly { readonly name: string; readonly text: string }[],
  callName: string = CALL_NAME,
): string[] {
  const problems: string[] = [];
  const read = new Map<string, string[]>();
  for (const file of files) {
    const source = ts.createSourceFile(file.name, file.text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === callName
      ) {
        const ids = node.arguments[1];
        if (!runsInJourney(node)) {
          problems.push(
            `${file.name}: an ${callName} call is not an awaited statement directly in a test's body`,
          );
        } else if (ids === undefined || !ts.isArrayLiteralExpression(ids)) {
          problems.push(`${file.name}: an ${callName} call does not name its rows in a list`);
        } else {
          for (const element of ids.elements) {
            if (!ts.isStringLiteral(element)) {
              problems.push(`${file.name}: an ${callName} call names a row by something computed`);
              continue;
            }
            read.set(element.text, [...(read.get(element.text) ?? []), file.name]);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  for (const row of rows) {
    const by = read.get(row.id) ?? [];
    if (by.length === 0) problems.push(`${row.id}: no journey reads it`);
    else if (by.length > 1) problems.push(`${row.id}: read ${by.length} times (${by.join(", ")})`);
    else if (by[0] !== row.spec) problems.push(`${row.id}: read in ${by[0]}, not ${row.spec}`);
  }
  for (const [id, by] of read) {
    if (!rows.some((row) => row.id === id))
      problems.push(`${id}: read in ${by.join(", ")} and not a row of the table`);
  }
  return problems;
}
