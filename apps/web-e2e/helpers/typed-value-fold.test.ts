import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import enCommon from "../../web/app/locales/en/common.json" with { type: "json" };
import enMaterialRequests from "../../web/app/locales/en/materialRequests.json" with {
  type: "json",
};
import enProfile from "../../web/app/locales/en/profile.json" with { type: "json" };
import enRewrite from "../../web/app/locales/en/rewrite.json" with { type: "json" };
import {
  CATALOGUE_TAG_CALL_NAME,
  CATALOGUE_TAG_ROWS,
  COUNT_SENTENCE_CALL_NAME,
  COUNT_SENTENCE_ROWS,
  countSentenceProblems,
  OPENED_FORM_CALL_NAME,
  OPENED_FORM_ROWS,
  OPENED_MENU_CALL_NAME,
  OPENED_MENU_ROWS,
  type OpenedMenuReading,
  openedMenuProblems,
  type SelectTextReading,
  HELD_SELECT_TEXTS,
  selectTextProblems,
  type TabRowReading,
  TYPED_VALUE_FOLD_ROWS,
  tabRowProblems,
  tagInRowProblems,
  typedValueFoldCallProblems,
} from "./typed-value-fold.ts";

/**
 * The table of typed values an operation opens (D-311, D-316), and the journeys that
 * read it. The readings themselves run in the e2e lane, inside the journeys;
 * what is held here is that the table is these rows and that every row is
 * still read, once, by the journey it names. The opened menus' table (D-312)
 * is held the same way, and so is the judge of one menu's reading; the opened
 * forms' table (D-321) is held the same way too, with the English strings a
 * form's row plants (D-324), the options it plants (D-328, D-332), the judge
 * of a select's reading and the judge of a tab row's shape (D-326), and so
 * are the count sentences' table (D-325) and the judge of one sentence's
 * reading, and the catalogue tags' table (D-348) and the judge of one tag's
 * reading.
 */

const TESTS = resolve(dirname(fileURLToPath(import.meta.url)), "../tests");

/** Every spec under `tests/`, the vrt and axe lanes included, by its path from there. */
function specFiles(): { name: string; text: string }[] {
  return readdirSync(TESTS, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts"))
    .sort()
    .map((path) => ({
      name: relative(TESTS, resolve(TESTS, path)),
      text: readFileSync(resolve(TESTS, path), "utf8"),
    }));
}

test("the typed-value table is these thirty-four rows", () => {
  assert.deepEqual(
    TYPED_VALUE_FOLD_ROWS.map(
      (row) =>
        `${row.spec}: ${row.id} = ${row.testId}${"record" in row ? "*" : ""}${"wide" in row ? "+" : ""} in ${row.box}${"band" in row ? ` behind ${row.band}` : ""}${"beside" in row ? " beside others" : ""}`,
    ),
    [
      'pools.spec.ts: pool-name = pool-link-* in [data-testid="pools-list"]',
      'pools.spec.ts: pool-delete-question = pool-delete-question-* in [data-testid="pools-list"]',
      'deletion.spec.ts: erase-person-question = erase-person-question in [data-testid="settings-modal"]',
      'profile.spec.ts: combobox-create-row = skills-bulk-create+ in [data-testid="skills-bulk-listbox"]',
      'import.spec.ts: import-conflict-title = import-conflict-entry-title in [data-testid="import-conflict-entry"]',
      'import.spec.ts: import-draft-title = import-draft-entry-title in [data-testid="import-draft-entry"]',
      'import.spec.ts: import-draft-value = import-draft-value in [data-testid="import-conflict-entry"]',
      'import.spec.ts: import-current-value = import-current-value in [data-testid="import-conflict-entry"]',
      'org.spec.ts: invite-pending-other-role = org-invite-failure-pending in [data-testid="org-members-error"]',
      'deletion.spec.ts: delete-question = delete-question in [data-testid="settings-modal"]',
      'deletion.spec.ts: leave-question = leave-question in [data-testid="settings-modal"]',
      'staff-sso.spec.ts: sso-delete-question = org-sso-delete-question in [data-testid="org-sso-provider"]',
      'pipeline.spec.ts: seat-switch-question = room-seat-question-on_hold in [data-testid="settings-seat"]',
      'pipeline.spec.ts: stage-move-question = transition-question-screening_passed in [data-testid="candidacy-moves"]',
      'decisions-staff.spec.ts: schedule-cancel-question = record-undo-question-* in [data-testid="decisions-log"]',
      'decisions.spec.ts: interview-cancel-question = record-cancel-question-* in [data-testid="decisions-log"]',
      'import.spec.ts: import-conflict-legend = import-conflict-field-position-legend in [data-testid="import-conflict-entry"]',
      'consent.spec.ts: combobox-hit-row = refusals-picker-option-0+ in [data-testid="refusals-picker-listbox"]',
      'pools.spec.ts: pool-kind = pool-kind-* in [data-testid="pools-list"]',
      'verification.spec.ts: room-skill-beside-badge = candidate-skills in [data-testid="candidate-skills"]',
      'verification.spec.ts: verification-claim-label = claim-label-/work/0 in [data-testid="verification-panel"]',
      'evaluation-requests.spec.ts: saved-evaluation-aspect = saved-evaluation-aspect in [data-testid="request-candidates"]',
      'evaluation-requests.spec.ts: saved-evaluation-answer = saved-evaluation-answer in [data-testid="request-candidates"]',
      'import.spec.ts: shelf-material-name = material-label-* in [data-testid="import-tray"] behind import-drawer-toggle beside others',
      'company-import-retry.spec.ts: rail-registered-name = import-row-label in [data-testid="import-tray"] behind import-drawer-toggle beside others',
      'decisions.spec.ts: decision-material-option-name = decision-material-name-* in [data-testid="decision-material-picker"] beside others',
      'evaluation-requests.spec.ts: room-material-name = room-material-name-* in [data-testid="room-materials"] beside others',
      'evaluation-requests.spec.ts: evaluation-panel-material-name = evaluation-candidate-material-name-* in [data-testid="evaluation-candidate-materials"] beside others',
      'import.spec.ts: rail-staged-name = import-staged-name in [data-testid="import-tray"] behind import-drawer-toggle beside others',
      'staff-form-validation-locale.spec.ts: room-request-name = room-material-request-name-* in [data-testid="room-material-requests"] beside others',
      'staff-form-validation-locale.spec.ts: room-declaration-name = room-material-declaration-name in [data-testid="room-material-requests"] beside others',
      'uiux-resilience.spec.ts: posting-skill-tag = posting-skills-required-chip-0 in [data-testid="posting-skills-required"]',
      'search.spec.ts: search-band-skill-tag = search-band-skills-chip-0 in [data-testid="search-band-skills"]',
      'search.spec.ts: search-condition-skill = search-chip-skl in [data-testid="search-cond-row"]',
    ],
  );
});

test("every row is read exactly once, by the journey it names, and the walk reads real specs", () => {
  const files = specFiles();
  // The walk is not empty and holds the journeys the rows name: a judge over nothing passes.
  for (const spec of new Set(TYPED_VALUE_FOLD_ROWS.map((row) => row.spec))) {
    assert.ok(
      files.some((file) => file.name === spec),
      `${spec} is not under tests/`,
    );
  }
  assert.deepEqual(typedValueFoldCallProblems(TYPED_VALUE_FOLD_ROWS, files), []);
});

const ROWS = [
  { id: "a", spec: "one.spec.ts" },
  { id: "b", spec: "one.spec.ts" },
  { id: "c", spec: "two.spec.ts" },
];
const journey = (body: string, callee = "test") =>
  `${callee}("a journey", async ({ page }) => {\n${body}\n});`;
const ONE_CALL = `await expectTypedValuesFold(page, ["a", "b"], poolId);`;
const TWO_CALL = `await expectTypedValuesFold(page, ["c"]);`;
const ONE = journey(ONE_CALL);
const TWO = journey(TWO_CALL);

test("the judge passes a table whose rows are each read once in their own file", () => {
  assert.deepEqual(
    typedValueFoldCallProblems(ROWS, [
      { name: "one.spec.ts", text: ONE },
      { name: "two.spec.ts", text: TWO },
    ]),
    [],
  );
});

test("the judge names a call that was removed from a journey", () => {
  assert.deepEqual(
    typedValueFoldCallProblems(ROWS, [
      { name: "one.spec.ts", text: ONE },
      { name: "two.spec.ts", text: journey(`// ${TWO_CALL}`) },
    ]),
    ["c: no journey reads it"],
  );
  assert.deepEqual(
    typedValueFoldCallProblems(ROWS, [
      { name: "one.spec.ts", text: journey(`await expectTypedValuesFold(page, ["a"], poolId);`) },
      { name: "two.spec.ts", text: TWO },
    ]),
    ["b: no journey reads it"],
  );
});

test("the judge names a reading whose row left the table", () => {
  assert.deepEqual(
    typedValueFoldCallProblems(ROWS.slice(0, 2), [
      { name: "one.spec.ts", text: ONE },
      { name: "two.spec.ts", text: TWO },
    ]),
    ["c: read in two.spec.ts and not a row of the table"],
  );
});

test("the judge names a row read twice, read in another file, or named by something computed", () => {
  assert.deepEqual(
    typedValueFoldCallProblems(ROWS, [
      { name: "one.spec.ts", text: `${ONE}\n${ONE}` },
      { name: "two.spec.ts", text: "" },
      { name: "three.spec.ts", text: TWO },
    ]),
    [
      "a: read 2 times (one.spec.ts, one.spec.ts)",
      "b: read 2 times (one.spec.ts, one.spec.ts)",
      "c: read in three.spec.ts, not two.spec.ts",
    ],
  );
  assert.deepEqual(
    typedValueFoldCallProblems(ROWS, [
      {
        name: "one.spec.ts",
        text: journey(
          `await expectTypedValuesFold(page, ids);\nawait expectTypedValuesFold(page, ["a", b]);`,
        ),
      },
      { name: "two.spec.ts", text: TWO },
    ]),
    [
      "one.spec.ts: an expectTypedValuesFold call does not name its rows in a list",
      "one.spec.ts: an expectTypedValuesFold call names a row by something computed",
      "b: no journey reads it",
    ],
  );
});

test("the judge counts a call in the try block of a journey that cleans up in finally", () => {
  assert.deepEqual(
    typedValueFoldCallProblems(ROWS, [
      {
        name: "one.spec.ts",
        text: journey(`try {\n${ONE_CALL}\n} finally {\nawait cleanUp();\n}`),
      },
      { name: "two.spec.ts", text: TWO },
    ]),
    [],
  );
});

test("the judge does not count a call no journey runs", () => {
  const notRun =
    "one.spec.ts: an expectTypedValuesFold call is not an awaited statement directly in a test's body";
  const unread = ["a: no journey reads it", "b: no journey reads it"];
  for (const text of [
    journey(ONE_CALL, "test.skip"),
    journey(ONE_CALL, "test.fixme"),
    journey(`if (false) ${ONE_CALL}`),
    journey(`if (process.env.CI) {\n${ONE_CALL}\n}`),
    journey(`false && (${ONE_CALL.slice(0, -1)});`),
    journey(`void ${ONE_CALL.slice("await ".length)}`),
    journey(`const later = async () => {\n${ONE_CALL}\n};`),
    journey(`try {\n} catch {\n${ONE_CALL}\n}`),
    journey(`try {\n${ONE_CALL}\n} catch {\n}`),
    journey(`try {\n${ONE_CALL}\n} catch {\n} finally {\n}`),
    journey(`try {\n} finally {\n${ONE_CALL}\n}`),
    journey(`try {\nif (flag) {\n${ONE_CALL}\n}\n} finally {\n}`),
    journey(`for (const turn of turns) {\ntry {\n${ONE_CALL}\n} finally {\n}\n}`),
    `async function helper(page, poolId) {\n${ONE_CALL}\n}`,
    ONE_CALL,
  ]) {
    assert.deepEqual(
      typedValueFoldCallProblems(ROWS, [
        { name: "one.spec.ts", text },
        { name: "two.spec.ts", text: TWO },
      ]),
      [notRun, ...unread],
      text,
    );
  }
});

test("the opened-menu table is these three rows", () => {
  assert.deepEqual(
    OPENED_MENU_ROWS.map(
      (row) => `${row.spec}: ${row.id} holds ${row.face}, plants ${row.planted.join(" ")}`,
    ),
    [
      "org.spec.ts: account-menu-staff holds shell-identity-org, plants shell-identity-name shell-identity-email shell-identity-org",
      "app-shell.spec.ts: account-menu-candidate holds shell-identity-name, plants shell-identity-name shell-identity-email",
      "org.spec.ts: invite-revoke-menu holds org-invite-revoke-confirm-, plants ",
    ],
  );
});

test("every opened menu is read exactly once, by the journey it names", () => {
  const files = specFiles();
  for (const spec of new Set(OPENED_MENU_ROWS.map((row) => row.spec))) {
    assert.ok(
      files.some((file) => file.name === spec),
      `${spec} is not under tests/`,
    );
  }
  assert.deepEqual(typedValueFoldCallProblems(OPENED_MENU_ROWS, files, OPENED_MENU_CALL_NAME), []);
});

test("the judge reads the opened menus' call by its own name: a removed call is named, the other reading's call is not counted", () => {
  const menuCall = `await expectOpenedMenuFits(page, ["a", "b"]);`;
  assert.deepEqual(
    typedValueFoldCallProblems(
      ROWS,
      [
        { name: "one.spec.ts", text: journey(menuCall) },
        { name: "two.spec.ts", text: journey(`await expectOpenedMenuFits(page, ["c"]);`) },
      ],
      OPENED_MENU_CALL_NAME,
    ),
    [],
  );
  assert.deepEqual(
    typedValueFoldCallProblems(
      ROWS,
      [
        { name: "one.spec.ts", text: journey(menuCall) },
        { name: "two.spec.ts", text: TWO },
      ],
      OPENED_MENU_CALL_NAME,
    ),
    ["c: no journey reads it"],
  );
  assert.deepEqual(
    typedValueFoldCallProblems(
      ROWS,
      [
        { name: "one.spec.ts", text: journey(menuCall, "test.skip") },
        { name: "two.spec.ts", text: journey(`await expectOpenedMenuFits(page, ["c"]);`) },
      ],
      OPENED_MENU_CALL_NAME,
    ),
    [
      "one.spec.ts: an expectOpenedMenuFits call is not an awaited statement directly in a test's body",
      "a: no journey reads it",
      "b: no journey reads it",
    ],
  );
});

test("the opened-form table is these three rows", () => {
  assert.deepEqual(
    OPENED_FORM_ROWS.map((row) => `${row.spec}: ${row.id} in ${row.box}`),
    [
      'profile.spec.ts: work-form in [data-testid="work-form"]',
      'profile.spec.ts: education-form in [data-testid="education-form"]',
      'org-settings.spec.ts: company-intro-form in [data-testid="company-intro-form"]',
    ],
  );
});

test("the planted strings are the English catalog's: the work form's label and button, none in the education form, the company introduction's two tabs and button", () => {
  // The values come from the catalog, so a reworded string is planted as
  // reworded; what is pinned is which elements carry which keys.
  assert.deepEqual(
    OPENED_FORM_ROWS.map((row) => ("planted" in row ? row.planted : [])),
    [
      [
        { testId: "work-form-achievements-label", text: enProfile.editor.field.achievements },
        { testId: "work-form-beautify", text: enRewrite.button },
      ],
      [],
      [
        { tab: 0, text: enCommon.mdEditor.write },
        { tab: 1, text: enCommon.mdEditor.preview },
        { testId: "company-intro-rewrite-beautify", text: enRewrite.button },
      ],
    ],
  );
  for (const row of OPENED_FORM_ROWS)
    for (const plant of "planted" in row ? row.planted : []) assert.notEqual(plant.text.trim(), "");
});

test("the work form's four year and month selects take the English catalog's empty options, and its employment select the longest English type in the option it shows; the education form's degree select takes the longest English degree in its empty option; the company introduction plants no option", () => {
  // The values come from the catalog; what is pinned is which selects carry which keys.
  const year = enProfile.editor.period.yearPlaceholder;
  const month = enProfile.editor.period.monthPlaceholder;
  const employment = enProfile.employmentType.temporary;
  const degree = enProfile.editor.studyType.kosen;
  assert.deepEqual(
    OPENED_FORM_ROWS.map((row) => ("plantedOptions" in row ? row.plantedOptions : [])),
    [
      [
        { testId: "work-form-start-year", text: year },
        { testId: "work-form-start-month", text: month },
        { testId: "work-form-end-year", text: year },
        { testId: "work-form-end-month", text: month },
        { testId: "work-form-employment", text: employment, chosen: true },
      ],
      [{ testId: "education-form-study-type", text: degree }],
      [],
    ],
  );
  for (const text of [year, month, employment, degree]) assert.notEqual(text.trim(), "");
});

// A select 80px wide: 1px borders, 10px and 32px of padding, 36px for its text.
const select = (width: number, trailing = 0): SelectTextReading => ({
  name: "work-form-start-month",
  box: 36,
  text: "Month",
  width,
  trailing,
});

test("a select whose widest option fits its text box is not named", () => {
  assert.deepEqual(selectTextProblems([select(20.2), select(36)]), []);
});

test("half a pixel past the text box is rounding", () => {
  assert.deepEqual(selectTextProblems([select(36.5)]), []);
});

test("a select whose widest option is wider than its text box is named, with the text and by how much", () => {
  assert.deepEqual(selectTextProblems([select(36), select(49)]), [
    'work-form-start-month: "Month" is 13.0px wider than the select\'s text box (36.0px)',
  ]);
});

test("the gap after the last letter is not counted", () => {
  // 1.8px of letter spacing after each of five letters: 36.4px of text and four gaps.
  assert.deepEqual(selectTextProblems([select(38.2, 1.8)]), []);
  assert.deepEqual(selectTextProblems([select(39, 1.8)]), [
    'work-form-start-month: "Month" is 1.2px wider than the select\'s text box (36.0px)',
  ]);
});

test("no select's cut is held", () => {
  assert.deepEqual(HELD_SELECT_TEXTS, []);
});

test("a held select is not named; the same cut under another name is", () => {
  const cut = { ...select(149.4), box: 137, text: "Part-time work" };
  assert.deepEqual(selectTextProblems([{ ...cut, name: "work-form-employment" }]), [
    'work-form-employment: "Part-time work" is 12.4px wider than the select\'s text box (137.0px)',
  ]);
  assert.deepEqual(
    selectTextProblems([{ ...cut, name: "work-form-employment" }], ["work-form-employment"]),
    [],
  );
  assert.deepEqual(
    selectTextProblems([{ ...cut, name: "education-form-kind" }], ["work-form-employment"]),
    ['education-form-kind: "Part-time work" is 12.4px wider than the select\'s text box (137.0px)'],
  );
});

// The employment select at 320: a 137px text box, 25.5px to a line. CI's face
// draws the longest Japanese type 149.4px wide, so it takes two lines.
const folding = (
  folded: NonNullable<SelectTextReading["folded"]>,
  width = 149.4,
): SelectTextReading => ({
  name: "work-form-employment",
  box: 137,
  text: "Part-time work",
  width,
  trailing: 0,
  folded,
});
const twoLines = { text: "Part-time work", needs: 51, has: 51, widest: 137 };

test("a folding select is not held to one line: an option wider than the text box is not named while the select is as high as its folded text", () => {
  assert.deepEqual(selectTextProblems([folding([twoLines])]), []);
  // Higher than the text needs — the control's floor, a touch target — is room.
  assert.deepEqual(selectTextProblems([folding([{ ...twoLines, has: 60 }])]), []);
  // No option was too long for one line: nothing was shown, nothing is named.
  assert.deepEqual(selectTextProblems([folding([], 120)]), []);
});

test("a folding select lower than its folded text is named, with the text and by how much; half a pixel is rounding", () => {
  // The height pinned to one line again: the second line is cut off.
  assert.deepEqual(selectTextProblems([folding([{ ...twoLines, has: 25.5 }])]), [
    'work-form-employment: "Part-time work" folds to 51.0px of lines, 25.5px more than the select gives its text (25.5px)',
  ]);
  assert.deepEqual(selectTextProblems([folding([{ ...twoLines, has: 50.5 }])]), []);
});

test("a folding select holding a word wider than its text box is named; every such option is named", () => {
  const word = { text: "Diplomingenieurwissenschaften", needs: 25.5, has: 25.5, widest: 240 };
  assert.deepEqual(selectTextProblems([folding([twoLines, word])]), [
    'work-form-employment: "Diplomingenieurwissenschaften" holds a word 103.0px wider than the select\'s text box (137.0px)',
  ]);
  assert.deepEqual(selectTextProblems([folding([{ ...word, widest: 137.5 }])]), []);
  assert.deepEqual(
    selectTextProblems([
      folding([
        { ...twoLines, has: 25.5 },
        { ...word, has: 0 },
      ]),
    ]).length,
    3,
  );
});

test("a select that keeps one line is held to one line whatever else is read", () => {
  // The same select with the folding taken off: the reading carries no `folded`.
  const { folded: _folded, ...oneLine } = folding([twoLines]);
  assert.deepEqual(selectTextProblems([oneLine]), [
    'work-form-employment: "Part-time work" is 12.4px wider than the select\'s text box (137.0px)',
  ]);
});

test("the company introduction's row is the one whose tab row is read, by its polish button", () => {
  assert.deepEqual(
    OPENED_FORM_ROWS.flatMap((row) => ("tabRow" in row ? [`${row.id}: ${row.tabRow.button}`] : [])),
    ["company-intro-form: company-intro-rewrite-beautify"],
  );
});

// The row on one line: tabs at the left, the button at the right end, the
// tablist ending on the row's 1px rule.
const tab = (left: number, right: number, top: number, lines = 1) => ({
  lines,
  left,
  right,
  top,
  bottom: top + 38.5,
});
const ONE_LINE: TabRowReading = {
  tabs: [tab(40, 100, 100.5), tab(104, 187, 100.5)],
  tablist: { left: 40, right: 187, top: 100.5, bottom: 139 },
  row: { left: 40, right: 380, top: 100, bottom: 140 },
  button: { left: 296, right: 380, top: 103, bottom: 137 },
};
// The row wrapped in reverse: the button on a line of its own above the tabs.
const WRAPPED: TabRowReading = {
  tabs: [tab(40, 100, 142.5), tab(104, 187, 142.5)],
  tablist: { left: 40, right: 187, top: 142.5, bottom: 181 },
  row: { left: 40, right: 255, top: 100, bottom: 182 },
  button: { left: 171, right: 255, top: 100, bottom: 134.3 },
};
const lifted = (reading: TabRowReading, bottom: number): TabRowReading => ({
  ...reading,
  tablist: reading.tablist === null ? null : { ...reading.tablist, bottom },
});

test("a tab row holds on one line and wrapped in reverse, to the rule's thickness", () => {
  assert.deepEqual(tabRowProblems(ONE_LINE), []);
  assert.deepEqual(tabRowProblems(WRAPPED), []);
  assert.deepEqual(tabRowProblems(lifted(WRAPPED, 180)), []);
  assert.deepEqual(tabRowProblems(lifted(WRAPPED, 183)), []);
  assert.deepEqual(
    tabRowProblems({ ...WRAPPED, button: { left: 39.5, right: 255.5, top: 100, bottom: 134.3 } }),
    [],
  );
});

test("a tab on two lines, tabs off the rule and a button past the row are each named", () => {
  assert.deepEqual(
    tabRowProblems({ ...ONE_LINE, tabs: [tab(40, 100, 100.5, 2), tab(104, 187, 100.5)] }),
    ["tab 0 draws its word on 2 lines"],
  );
  assert.deepEqual(
    tabRowProblems({ ...ONE_LINE, tabs: [tab(40, 100, 100.5), tab(104, 187, 100.5, 0)] }),
    ["tab 1 draws its word on 0 lines"],
  );
  // Wrapped the plain way: the button's line sits between the tabs and the rule.
  assert.deepEqual(tabRowProblems(lifted(WRAPPED, 138)), [
    "the tabs end 44.0px above the row's rule",
  ]);
  assert.deepEqual(tabRowProblems(lifted(WRAPPED, 179.9)), [
    "the tabs end 2.1px above the row's rule",
  ]);
  assert.deepEqual(tabRowProblems(lifted(WRAPPED, 185)), [
    "the tabs end 3.0px below the row's rule",
  ]);
  // Without wrapping at 320px, the English button would overflow the row.
  assert.deepEqual(
    tabRowProblems({ ...ONE_LINE, button: { left: 329, right: 413, top: 103, bottom: 137 } }),
    ["the button is 33.0px past the row's right"],
  );
  assert.deepEqual(
    tabRowProblems({ ...ONE_LINE, button: { left: 39, right: 123, top: 99, bottom: 141 } }),
    [
      "the button is 1.0px past the row's left",
      "the button is 1.0px past the row's top",
      "the button is 1.0px past the row's bottom",
      "the button is drawn over tab 0",
      "the button is drawn over tab 1",
    ],
  );
});

test("a row that fits by hiding something is named: clipped tabs, a tablist past the row, boxes drawn over each other", () => {
  // The tablist is squeezed to the room beside the button and clips: each
  // word is still on one line and nothing is wider than a box that clips.
  const squeezed = { left: 40, right: 162.7, top: 100.5, bottom: 139 };
  assert.deepEqual(tabRowProblems({ ...ONE_LINE, tablist: squeezed }), [
    "tab 1 is 24.3px past the tablist's right",
  ]);
  assert.deepEqual(
    tabRowProblems({ ...ONE_LINE, tabs: [tab(30, 100, 100.5), tab(104, 187, 100.5)] }),
    ["tab 0 is 10.0px past the tablist's left"],
  );
  assert.deepEqual(
    tabRowProblems({
      ...ONE_LINE,
      tablist: { left: 30, right: 400, top: 100.5, bottom: 139 },
    }),
    ["the tablist is 10.0px past the row's left", "the tablist is 20.0px past the row's right"],
  );
  // The button laid over the tabs' line, and one tab pulled over the other.
  assert.deepEqual(
    tabRowProblems({ ...ONE_LINE, button: { left: 130.7, right: 215, top: 103, bottom: 137 } }),
    ["the button is drawn over tab 1"],
  );
  assert.deepEqual(
    tabRowProblems({ ...ONE_LINE, tabs: [tab(40, 100, 100.5), tab(90, 187, 100.5)] }),
    ["tab 0 is drawn over tab 1"],
  );
  // Boxes that only touch are not over each other.
  assert.deepEqual(
    tabRowProblems({ ...ONE_LINE, tabs: [tab(40, 104.4, 100.5), tab(104, 187, 100.5)] }),
    [],
  );
});

test("no tablist, a tablist with no tab and a button outside the row are each named", () => {
  assert.deepEqual(tabRowProblems({ ...ONE_LINE, tablist: null }), [
    "no tablist drawn in the form",
  ]);
  assert.deepEqual(tabRowProblems({ ...ONE_LINE, row: null }), ["no tablist drawn in the form"]);
  assert.deepEqual(tabRowProblems({ ...ONE_LINE, tabs: [], button: null }), [
    "the tablist draws no tab",
    "the button is not drawn in the tab row",
  ]);
});

test("every opened form is read exactly once, by the journey it names", () => {
  const files = specFiles();
  for (const spec of new Set(OPENED_FORM_ROWS.map((row) => row.spec))) {
    assert.ok(
      files.some((file) => file.name === spec),
      `${spec} is not under tests/`,
    );
  }
  assert.deepEqual(typedValueFoldCallProblems(OPENED_FORM_ROWS, files, OPENED_FORM_CALL_NAME), []);
});

test("the judge reads the opened forms' call by its own name: a removed call is named", () => {
  const formCall = `await expectOpenedFormFits(page, ["a", "b"]);`;
  const others = { name: "two.spec.ts", text: journey(`await expectOpenedFormFits(page, ["c"]);`) };
  assert.deepEqual(
    typedValueFoldCallProblems(
      ROWS,
      [{ name: "one.spec.ts", text: journey(formCall) }, others],
      OPENED_FORM_CALL_NAME,
    ),
    [],
  );
  assert.deepEqual(
    typedValueFoldCallProblems(
      ROWS,
      [{ name: "one.spec.ts", text: journey(`// ${formCall}`) }, others],
      OPENED_FORM_CALL_NAME,
    ),
    ["a: no journey reads it", "b: no journey reads it"],
  );
});

test("the count-sentence table is this one row", () => {
  assert.deepEqual(
    COUNT_SENTENCE_ROWS.map(
      (row) =>
        `${row.spec}: ${row.id} = ${row.sentence}* beside ${row.beside}* behind ${row.band} in ${row.box}, plants “${row.plant.beside}” “${row.plant.lead}” “${row.plant.count}”`,
    ),
    [
      'import.spec.ts: shelf-tag-shared-count = material-shared-* beside material-disclosure-* behind import-drawer-toggle in [data-testid="import-tray"], plants “Share automatically after a passed interview” “· Permission for ” “11 companies”',
    ],
  );
});

test("what the shelf tag's row plants is the English catalogue's own sentences", () => {
  const { policy, sharedChip } = enProfile.materials;
  const [row] = COUNT_SENTENCE_ROWS;
  // The longest of the three policies, so the tag is at its narrowest fit;
  // its wording is held by the table's test above.
  const longest = Object.values(policy).sort((a, b) => b.length - a.length)[0];
  assert.equal(row.plant.beside, longest);
  assert.ok(row.plant.lead.startsWith("· "));
  const sentence = `${row.plant.lead.slice(2)}${row.plant.count.replace(/^\d+/u, "#")}`;
  assert.ok(sharedChip.includes(`other {${sentence}}`), sharedChip);
});

test("every count sentence is read exactly once, by the journey it names", () => {
  const files = specFiles();
  for (const spec of new Set(COUNT_SENTENCE_ROWS.map((row) => row.spec))) {
    assert.ok(
      files.some((file) => file.name === spec),
      `${spec} is not under tests/`,
    );
  }
  assert.deepEqual(
    typedValueFoldCallProblems(COUNT_SENTENCE_ROWS, files, COUNT_SENTENCE_CALL_NAME),
    [],
  );
});

test("the judge reads the count sentences' call by its own name: a removed call is named", () => {
  const countCall = `await expectCountSentenceWhole(page, ["a", "b"], materialId);`;
  const others = {
    name: "two.spec.ts",
    text: journey(`await expectCountSentenceWhole(page, ["c"], materialId);`),
  };
  assert.deepEqual(
    typedValueFoldCallProblems(
      ROWS,
      [{ name: "one.spec.ts", text: journey(countCall) }, others],
      COUNT_SENTENCE_CALL_NAME,
    ),
    [],
  );
  assert.deepEqual(
    typedValueFoldCallProblems(
      ROWS,
      [{ name: "one.spec.ts", text: journey(`// ${countCall}`) }, others],
      COUNT_SENTENCE_CALL_NAME,
    ),
    ["a: no journey reads it", "b: no journey reads it"],
  );
});

test("a count on one line with its unit holds; a count apart from its unit, a sentence that is not the planted one and a missing sentence are each named", () => {
  const plant = { beside: "Policy", lead: "· Permission for ", count: "11 companies" };
  const text = "· Permission for 11 companies";
  assert.deepEqual(countSentenceProblems({ text, countLines: 1 }, plant), []);
  assert.deepEqual(countSentenceProblems({ text, countLines: 2 }, plant), [
    "“11 companies” is drawn on 2 lines — the count left its unit",
  ]);
  assert.deepEqual(
    countSentenceProblems({ text: "· Shared with 1 company", countLines: 1 }, plant),
    ["the sentence drawn is “· Shared with 1 company”, not the planted one"],
  );
  assert.deepEqual(countSentenceProblems({ text: null, countLines: 0 }, plant), [
    "no rendered count sentence on the page",
  ]);
  assert.deepEqual(countSentenceProblems({ text, countLines: 0 }, plant), [
    "the sentence holds no count",
  ]);
});

test("the catalogue-tag table is this one row, and it plants the English catalogue's longest sentence", () => {
  assert.deepEqual(
    CATALOGUE_TAG_ROWS.map(
      (row) => `${row.spec}: ${row.id} = ${row.tag} in ${row.box}, plants “${row.plant}”`,
    ),
    [
      'staff-form-validation-locale.spec.ts: room-declaration-planned-tag = room-material-declaration-planned in [data-testid="room-material-requests"], plants “Request planned: After a passed interview”',
    ],
  );
  const { declaration, stage } = enMaterialRequests;
  const longest = Object.values(stage).sort((a, b) => b.length - a.length)[0] ?? "";
  assert.equal(CATALOGUE_TAG_ROWS[0].plant, declaration.scheduledChip.replace("{stage}", longest));
});

test("every catalogue tag is read exactly once, by the journey it names", () => {
  const files = specFiles();
  for (const spec of new Set(CATALOGUE_TAG_ROWS.map((row) => row.spec))) {
    assert.ok(
      files.some((file) => file.name === spec),
      `${spec} is not under tests/`,
    );
  }
  assert.deepEqual(
    typedValueFoldCallProblems(CATALOGUE_TAG_ROWS, files, CATALOGUE_TAG_CALL_NAME),
    [],
  );
});

test("a tag inside its row holds; a tag past its row, a tag that does not draw the planted sentence and a missing tag are each named", () => {
  const plant = "Request planned: After a passed interview";
  const row = { left: 45, right: 275 };
  assert.deepEqual(
    tagInRowProblems({ text: plant, tag: { left: 45, right: 275.6 }, row }, plant),
    [],
  );
  assert.deepEqual(tagInRowProblems({ text: plant, tag: { left: 45, right: 373.9 }, row }, plant), [
    "the tag runs 99px past its row",
  ]);
  assert.deepEqual(
    tagInRowProblems({ text: "Request planned after the interview", tag: row, row }, plant),
    ["the tag draws “Request planned after the interview”, not the planted sentence"],
  );
  assert.deepEqual(tagInRowProblems({ text: null, tag: row, row }, plant), [
    "no rendered tag on the page",
  ]);
});

const INSIDE: OpenedMenuReading = {
  viewport: 320,
  face: true,
  menu: { left: 0, right: 320 },
  items: [
    { name: "Dark", left: 212.3, right: 315 },
    { name: "Sign out", left: 5, right: 315 },
  ],
  lines: [2, 3],
};
const LINES = ["shell-identity-name", "shell-identity-email"];

test("a menu inside the viewport whose planted lines fold holds, to half a pixel of rounding", () => {
  assert.deepEqual(openedMenuProblems(INSIDE, LINES), []);
  assert.deepEqual(
    openedMenuProblems({ ...INSIDE, menu: { left: -0.5, right: 320.5 } }, LINES),
    [],
  );
});

test("a menu or an item past either edge is named with how far", () => {
  assert.deepEqual(openedMenuProblems({ ...INSIDE, menu: { left: 0, right: 330 } }, LINES), [
    "the menu: 10.0px past the right edge",
  ]);
  assert.deepEqual(openedMenuProblems({ ...INSIDE, menu: { left: -0.6, right: 320 } }, LINES), [
    "the menu: 0.6px past the left edge",
  ]);
  assert.deepEqual(
    openedMenuProblems(
      {
        ...INSIDE,
        menu: { left: 0, right: 462.2 },
        items: [{ name: "Dark", left: 316, right: 457.2 }],
      },
      LINES,
    ),
    ["the menu: 142.2px past the right edge", 'item "Dark": 137.2px past the right edge'],
  );
});

test("no menu, another face of the menu, a menu with nothing to press, a missing line and a line that kept the word whole are each named", () => {
  assert.deepEqual(openedMenuProblems({ ...INSIDE, face: false }, LINES), [
    "the opened menu is not the face the row names",
  ]);
  assert.deepEqual(openedMenuProblems({ ...INSIDE, menu: null }, LINES), [
    "no opened menu on the page",
  ]);
  assert.deepEqual(openedMenuProblems({ ...INSIDE, items: [] }, LINES), ["the menu holds no item"]);
  assert.deepEqual(openedMenuProblems({ ...INSIDE, lines: [0, 1] }, LINES), [
    "shell-identity-name: no rendered line with text in the menu",
    "shell-identity-email: the word stays on one line — it is cut or widens the menu",
  ]);
  // A row that plants nothing reads the two boxes alone.
  assert.deepEqual(openedMenuProblems({ ...INSIDE, lines: [] }, []), []);
});
