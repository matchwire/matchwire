import { expect, test } from "@playwright/test";
import {
  collectBoxContents,
  collectOneLineButtons,
  collectSwitchTable,
  contentWiderThanBox,
  oneLineButtonProblems,
  switchTableProblems,
} from "../../helpers/reflow-geometry";
import { themeForProject, viewportForProject } from "../../helpers/vrt-inventory";

/**
 * Reading 5's collector runs inside the browser, so the unit tests pin the
 * verdict over its numbers but not which boxes it hands back. This spec does:
 * one fixture page per clause, each a box about 120px wide named as the container.
 */
const PAGE_HEAD = `<!doctype html><html><head><style>
  body { margin: 0; font: 12.5px sans-serif; }
  [data-testid="host"] { width: 120px; }
</style></head><body>`;
const WORD = "Unbreakablewordthatislongerthanitsbox";
const host = (inner: string, style = "") =>
  `<div data-testid="host" style="${style}">${inner}</div>`;

const CASES: readonly {
  name: string;
  body: string;
  found: boolean;
  wider: RegExp[];
  /** The case is about a line the browser holds by hanging a bracket: skipped, visibly, where the font does not hang. */
  hangs?: true;
}[] = [
  {
    name: "a word longer than its box is content wider than the box, and the container that lets it through is too",
    body: host(`<p style="margin:0">${WORD}</p>`),
    found: true,
    wider: [/^div\[data-testid="host"\]/, /^p /],
  },
  {
    name: "a word that breaks inside its box is not",
    body: host(`<p style="margin:0;overflow-wrap:anywhere">${WORD}</p>`),
    found: true,
    wider: [],
  },
  {
    name: "a box that clips or scrolls its own overflow owns it: only the box inside is read",
    body: host(
      `<p style="margin:0;overflow-x:auto"><span style="display:block">${WORD}</span></p>`,
    ),
    found: true,
    wider: [/^span /],
  },
  {
    name: "an inline element has no box of its own: the block around it is the one read",
    body: host(`<p style="margin:0"><a href="#x">${WORD}</a></p>`),
    found: true,
    wider: [/^div\[data-testid="host"\]/, /^p /],
  },
  {
    name: "an inline-flex link wider than its line reddens the line it sits on",
    body: host(`<p style="margin:0"><a href="#x" style="display:inline-flex">${WORD}</a></p>`),
    found: true,
    wider: [/^div\[data-testid="host"\]/, /^p /],
  },
  {
    name: "an inline-flex link held to its line and breaking anywhere leaves nothing wider",
    body: host(
      `<p style="margin:0"><a href="#x" style="display:inline-flex;max-width:100%;overflow-wrap:anywhere">${WORD}</a></p>`,
    ),
    found: true,
    wider: [],
  },
  {
    name: "a form control's long value is the field's own scroll",
    body: host(`<input style="width:100px;box-sizing:border-box" value="${WORD}${WORD}">`),
    found: true,
    wider: [],
  },
  {
    name: "a full-width closing bracket hung past the line's end is not content leaving the box",
    // Ten full-width characters in a box nine and three quarters wide: the line holds only because the bracket hangs.
    body: host("試用期間（期間・条）", "width:122px"),
    found: true,
    wider: [],
    hangs: true,
  },
  {
    name: "the same line ending in a letter wraps, and a box too narrow for one character still reddens",
    body: host(`<p style="margin:0">試用期間（期間・条件</p><p style="margin:0;width:6px">件</p>`),
    found: true,
    wider: [/^p “件”/],
  },
  {
    name: "a container that is not drawn is not found, and nothing inside it is read",
    body: host(`<p style="margin:0">${WORD}</p>`, "display:none"),
    found: false,
    wider: [],
  },
];

for (const entry of CASES) {
  test(entry.name, async ({ page }, testInfo) => {
    test.skip(
      themeForProject(testInfo.project.name) === "dark" ||
        viewportForProject(testInfo.project.name) !== "desktop",
      "Only desktop-light measures geometry because theme and project viewport have no effect",
    );
    await page.setContent(`${PAGE_HEAD}${entry.body}</body></html>`);
    if (entry.hangs === true) {
      const raw = await page.evaluate(() => {
        const box = document.querySelector('[data-testid="host"]');
        return box === null ? 0 : box.scrollWidth - box.clientWidth;
      });
      test.skip(
        raw <= 1,
        "This font does not hang closing brackets at line ends, so rereading cannot affect a line",
      );
    }
    const contents = await page.evaluate(collectBoxContents, ['[data-testid="host"]', ".absent"]);
    expect(contents.found).toEqual([entry.found, false]);
    const lines = contentWiderThanBox(contents.wider);
    expect(lines, lines.join("\n")).toHaveLength(entry.wider.length);
    for (const [index, pattern] of entry.wider.entries()) expect(lines[index]).toMatch(pattern);
    // The re-read leaves no inline style behind.
    expect(await page.locator('[style*="text-spacing-trim"]').count()).toBe(0);
  });
}

/**
 * The switch-table collector runs inside the browser too: one fixture page per
 * clause of what it hands back.
 */
const SWITCH_ROW = { face: "fixture", testId: "switches", switches: true };
const switchTable = (boxStyle: string, tableStyle: string, buttonStyle: string, headStyle = "") =>
  `<div style="width:120px;${boxStyle}"><table data-testid="switches" style="border-collapse:collapse;${tableStyle}"><thead ${headStyle}><tr><th>Type</th><th>Email</th></tr></thead><tbody><tr>
    <td>Name</td>
    <td><button role="switch" aria-checked="true" aria-label="mail" style="font:inherit;padding:0;border:0;${buttonStyle}">On</button></td>
  </tr></tbody></table></div>`;
/** A table with no switch: an address column that gives way and one fact column. */
const FACT_ROW = { face: "fixture", testId: "switches", switches: false };
const CHIP = (style: string) =>
  `<span style="display:inline-flex;align-items:center;padding:4px 6px;border:1px solid;border-radius:9px;${style}">Expired</span>`;
const factTable = (fact: string, cellStyle = "white-space:nowrap") =>
  `<div style="width:240px"><table data-testid="switches" style="border-collapse:collapse;width:100%"><thead><tr><th>Email</th><th style="white-space:nowrap">Expiry</th></tr></thead><tbody><tr>
    <td style="overflow-wrap:anywhere">a@example.com</td>
    <td style="${cellStyle}">${fact}</td>
  </tr></tbody></table></div>`;
const SWITCH_CASES: readonly {
  name: string;
  body: string;
  problems: RegExp[];
  /** The row's stacking width, where the case is about the stacked form. */
  stacksUnder?: number;
  /** The columns the row holds to one line, where the case is about a cell's lines. */
  oneLineColumns?: readonly number[];
}[] = [
  {
    name: "a table inside its scroll box, its switch on one line, reads clean",
    body: switchTable("overflow-x:auto", "width:100%", "white-space:nowrap"),
    problems: [],
  },
  {
    name: "a switch squeezed under its word stands the word up: two lines",
    body: switchTable("overflow-x:auto", "width:100%", "width:14px;overflow-wrap:anywhere"),
    problems: [/the switch “mail” draws its word on 2 lines/],
  },
  {
    name: "a table wider than the box that scrolls it is read off the scroll box",
    body: switchTable("overflow-x:auto", "width:200px", "white-space:nowrap"),
    problems: [/the table is 200 in a box of 120 \(\+80\)/],
  },
  {
    name: "with no scroll box, the table's parent is the box",
    body: switchTable("", "width:200px", "white-space:nowrap"),
    problems: [/the table is 200 in a box of 120 \(\+80\)/],
  },
  {
    name: "a heading row that is not drawn reads as the stacked form: red in a box that holds the columns",
    body: switchTable(
      "overflow-x:auto",
      "width:100%",
      "white-space:nowrap",
      'style="display:none"',
    ),
    problems: [/a box of 120 holds the columns and no heading row is drawn/],
  },
  {
    name: "a heading row still drawn in a box under the row's stacking width is red",
    body: switchTable("overflow-x:auto", "width:100%", "white-space:nowrap"),
    stacksUnder: 200,
    problems: [/a box of 120 is under 200 and the table still draws its heading row/],
  },
  {
    name: "a heading row not drawn in a box under the row's stacking width reads clean",
    body: switchTable(
      "overflow-x:auto",
      "width:100%",
      "white-space:nowrap",
      'style="display:none"',
    ),
    stacksUnder: 200,
    problems: [],
  },
  {
    name: "a table that is not drawn is not found",
    body: switchTable("display:none", "", ""),
    problems: [/no rendered table on fixture/],
  },
  {
    name: "a switch that is not drawn is not read: a face that should draw one is red",
    body: switchTable("overflow-x:auto", "width:100%", "display:none"),
    problems: [/no switch in the table on fixture/],
  },
  {
    name: "a held column whose heading and cell stand on one line reads clean, a word not drawn beside the date left out",
    body: factTable('<span style="display:none"> · Expiry </span><span>2026/12/05</span>'),
    oneLineColumns: [1],
    problems: [],
  },
  {
    name: "a held column's cell folded under its neighbour is two lines",
    body: factTable("2026/12/05", "width:30px;overflow-wrap:anywhere"),
    oneLineColumns: [1],
    problems: [/column 1 draws “2026\/12\/05” on \d+ lines/],
  },
  {
    name: "a chip beside its separator is one line, its own taller box not counted",
    body: factTable(`<span> · </span>${CHIP("")}`),
    oneLineColumns: [1],
    problems: [],
  },
  {
    name: "a chip whose word folds inside it is two lines, the chip's box not bridging them",
    body: factTable(CHIP("width:40px;white-space:normal;overflow-wrap:anywhere")),
    oneLineColumns: [1],
    problems: [/column 1 draws “Expired” on \d+ lines/],
  },
];

for (const entry of SWITCH_CASES) {
  test(`switch table: ${entry.name}`, async ({ page }, testInfo) => {
    test.skip(
      themeForProject(testInfo.project.name) === "dark" ||
        viewportForProject(testInfo.project.name) !== "desktop",
      "One project covers the collector",
    );
    await page.setContent(`${PAGE_HEAD}${entry.body}</body></html>`);
    const row =
      entry.oneLineColumns !== undefined
        ? { ...FACT_ROW, oneLineColumns: entry.oneLineColumns }
        : entry.stacksUnder === undefined
          ? SWITCH_ROW
          : { ...SWITCH_ROW, stacksUnder: entry.stacksUnder };
    const lines = switchTableProblems(row, await page.evaluate(collectSwitchTable, row.testId));
    expect(lines, lines.join("\n")).toHaveLength(entry.problems.length);
    for (const [index, pattern] of entry.problems.entries()) expect(lines[index]).toMatch(pattern);
  });
}

/**
 * The one-line-button collector runs inside the browser too: one fixture page
 * per clause of what it hands back. The row is 200px wide inside 10px of
 * padding, so its content box runs from 10 to 210.
 */
const BUTTON_ROW = { face: "fixture", testId: "run", row: "wraps" } as const;
const buttonRow = (
  rowStyle: string,
  buttonStyle: string,
  before = '<span style="flex:1 1 60px">Prompt</span>',
) =>
  `<div style="display:flex;gap:8px;width:200px;padding:0 10px;${rowStyle}">${before}<button data-testid="run" style="font:inherit;padding:0 4px;border:0;${buttonStyle}"><span aria-hidden="true">✦</span> Regenerate</button></div>`;
const BUTTON_CASES: readonly {
  name: string;
  body: string;
  row?: { face: string; testId: string; prefix?: true; row?: "wraps" };
  problems: RegExp[];
}[] = [
  {
    name: "a button on one line at the end of a row that wraps reads clean",
    body: buttonRow("flex-wrap:wrap", "white-space:nowrap"),
    problems: [],
  },
  {
    name: "a button moved under a neighbour that takes the whole row, at the row's start, reads clean",
    body: buttonRow(
      "flex-wrap:wrap",
      "white-space:nowrap",
      '<span style="flex:1 1 200px">Prompt</span>',
    ),
    problems: [],
  },
  {
    name: "a button squeezed under its word folds it: not nowrap, two lines",
    body: buttonRow("flex-wrap:wrap", "white-space:normal;width:3em;overflow-wrap:anywhere"),
    problems: [/run: white-space is normal, not nowrap/, /run: the word is drawn on \d+ lines/],
  },
  {
    name: "a nowrap button whose child folds the word is two lines: the text's boxes are read, not the child's",
    body: buttonRow(
      "flex-wrap:wrap",
      // The shared Button's own shape: its child is a flex item, one box around both lines.
      "white-space:nowrap;width:4em;display:inline-flex;align-items:center",
    ).replace(
      " Regenerate",
      '<span style="white-space:normal;overflow-wrap:anywhere;min-width:0">Regenerate</span>',
    ),
    problems: [/run: the word is drawn on \d+ lines/],
  },
  {
    name: "a button whose word fits without nowrap is still red: the shape is read, not the width",
    body: buttonRow("flex-wrap:wrap", "white-space:normal"),
    problems: [/run: white-space is normal, not nowrap/],
  },
  {
    name: "a row that does not wrap is red while its button keeps one line",
    body: buttonRow("", "white-space:nowrap"),
    problems: [/run: the row's flex-wrap is nowrap, not wrap/],
  },
  {
    name: "a button under its neighbour and pushed to the row's end is red",
    body: buttonRow(
      "flex-wrap:wrap",
      "white-space:nowrap;margin-left:auto",
      '<span style="flex:1 1 200px">Prompt</span>',
    ),
    problems: [/run: under its neighbour, the button starts at \d+ in a row that starts at 10/],
  },
  {
    name: "a button beside its neighbour and short of the row's end is red",
    body: buttonRow(
      "flex-wrap:wrap",
      "white-space:nowrap",
      '<span style="flex:none">Prompt</span>',
    ),
    problems: [/run: beside its neighbour, the button ends at \d+ in a row that ends at 210/],
  },
  {
    name: "a button with nothing drawn before it in a row that wraps is red",
    body: buttonRow(
      "flex-wrap:wrap",
      "white-space:nowrap",
      '<span style="display:none">Prompt</span>',
    ),
    problems: [/run: nothing is drawn before the button in its row/],
  },
  {
    name: "a button that is not drawn is not read: its row is red",
    body: buttonRow("flex-wrap:wrap", "white-space:nowrap;display:none"),
    problems: [/run: no rendered button on fixture/],
  },
  {
    name: "a prefix row reads every button that starts with its test id; without `row` the parent is not judged",
    body: `${buttonRow("", "white-space:nowrap")}${buttonRow("", "white-space:nowrap").replace('data-testid="run"', 'data-testid="run-2" data-fold').replace("white-space:nowrap", "white-space:normal")}`,
    row: { face: "fixture", testId: "run", prefix: true },
    problems: [/run-2: white-space is normal, not nowrap/],
  },
];

for (const entry of BUTTON_CASES) {
  test(`one-line button: ${entry.name}`, async ({ page }, testInfo) => {
    test.skip(
      themeForProject(testInfo.project.name) === "dark" ||
        viewportForProject(testInfo.project.name) !== "desktop",
      "One project covers the collector",
    );
    await page.setContent(`${PAGE_HEAD}${entry.body}</body></html>`);
    const row = entry.row ?? BUTTON_ROW;
    const [readings] = await page.evaluate(collectOneLineButtons, [row]);
    const lines = oneLineButtonProblems(row, readings ?? []);
    expect(lines, lines.join("\n")).toHaveLength(entry.problems.length);
    for (const [index, pattern] of entry.problems.entries()) expect(lines[index]).toMatch(pattern);
  });
}
