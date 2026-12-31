import assert from "node:assert/strict";
import { test } from "node:test";
import { CHAT_REGION_NAME } from "./quality-ui-record.ts";
import {
  locatableScreen,
  locateScreen,
  readLocator,
  readScreen,
  readUpstreamText,
  resolveScreen,
  type ScreenNode,
} from "./quality-ui-meaning.ts";

const snapshot = `- region "${CHAT_REGION_NAME}" [ref=e1] [cursor=pointer] [aria-hidden]:
  - paragraph: Synthetic opening
  - textbox "Reply" [ref=e2]: "I can work two days in the office."
  - button "Send reply" [ref=e3]
- link "History" [ref=e4]:
  - /url: /decisions?tab=log`;
const wrap = (text: string) => ({ content: [{ type: "text", text }] });
test("snapshot parsing keeps synthetic prose and resolves only unique semantic chains", () => {
  const source = readUpstreamText(
    wrap(
      `### Page\n- Page URL: http://127.0.0.1:1/\n### Snapshot\n\`\`\`yaml\n${snapshot}\n\`\`\``,
    ),
    "snapshot",
  );
  const screen = readScreen(source);
  const locator = readLocator(
    `page.getByRole('region', {name:'${CHAT_REGION_NAME}'}).getByRole('textbox', {name:'Reply',exact:true})`,
  );
  assert.equal(resolveScreen(screen, locator).text, "I can work two days in the office.");
  assert.equal(resolveScreen(screen, locator).ref, "e2");
  assert.equal(screen[1]?.href, "/decisions?tab=log");
  assert.throws(() => resolveScreen([...screen, ...screen], locator));
  assert.throws(() => resolveScreen(screen, readLocator(`getByRole('button', {name:'Other'})`)));
});
test("locator code cannot introduce arbitrary selectors, calls, options, interpolation or fallback", () => {
  for (const code of [
    `page.locator('button')`,
    `page.getByRole('button').nth(0)`,
    `getByRole('button', {name:/Send/})`,
    `getByRole('button', {name:'Send',exact:false})`,
    `getByRole('button', {name:'Send',has:other})`,
    `getByRole('button', {name:'Send',name:'Other'})`,
    `getByRole('button'); fetch('outside')`,
    `await getByRole('button')`,
    `getByRole(unknown)`,
    "getByRole(`button`)",
    `getByRole('button' {name:'Send'})`,
    `arbitrary.getByRole('button')`,
    `getByRole('button', {...options})`,
  ])
    assert.throws(() => readLocator(code), code);
  assert.deepEqual(readLocator(`getByLabel('Reply', {exact:true})`), [
    { by: "label", role: "", name: "Reply", exact: true },
  ]);
});
test("unknown Markdown, YAML shapes and ARIA descriptors fail closed", () => {
  for (const text of [
    `### Snapshot\n\`\`\`js\n${snapshot}\n\`\`\``,
    `### Console messages\nsecret`,
    `### Result\nfirst\n\nsecond`,
    `### Snapshot\ntext`,
  ])
    assert.throws(() => readUpstreamText(wrap(text), "snapshot"));
  for (const yaml of [
    "arbitrary: map",
    "- [array]",
    '- button "Send" [unknown=true]',
    "- text: {bad: map}",
    "- &a text\n- *a",
  ])
    assert.throws(() => readScreen(yaml), yaml);
  assert.equal(
    readUpstreamText(wrap("### Result\ngetByRole('button', { name: 'Send' })"), "locator"),
    "getByRole('button', { name: 'Send' })",
  );
});

const flatten = (rows: ScreenNode[]): ScreenNode[] =>
  rows.flatMap((row) => [row, ...flatten(row.children)]);
/** A fixed sequence, so a red names the same screen on every run. */
const sequence = (seed: number) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};
test("the locatable set is exactly the nodes locateScreen returns a chain for", () => {
  const located = (screen: ScreenNode[], node: ScreenNode) => {
    try {
      locateScreen(screen, node);
      return true;
    } catch {
      return false;
    }
  };
  const agree = (screen: ScreenNode[], label: string) => {
    const set = locatableScreen(screen);
    const rows = flatten(screen);
    for (const [index, node] of rows.entries())
      assert.equal(set.has(node), located(screen, node), `${label} node ${index}`);
    return rows.map((node) => set.has(node));
  };
  // The 2026-12-07 shape: named controls beside unnamed paragraphs and rows.
  const exchange = readScreen(`- main [ref=e1]:
  - heading "Exchange" [ref=e2] [level=1]
  - link "Calendar" [ref=e3]:
    - /url: /calendar
  - paragraph [ref=e4]: First synthetic line
  - paragraph [ref=e5]: Second synthetic line
  - list [ref=e6]:
    - listitem [ref=e7]: First row
    - listitem [ref=e8]: Second row
  - paragraph: No ref
- navigation "Global" [ref=e9]:
  - link "Home" [ref=e10]
  - button "Same" [ref=e11]
  - button "Same" [ref=e12]
- navigation "Section" [ref=e13]:
  - link "Home" [ref=e14]`);
  assert.deepEqual(agree(exchange, "exchange"), [
    ...[true, true, true, false, false, true, false, false, false],
    ...[true, true, false, false],
    ...[true, true],
  ]);
  const node = (role: string, name: string, ref: string, children: ScreenNode[] = []) => ({
    role,
    name,
    text: "",
    ref,
    children,
  });
  let refs = 0;
  const under = (names: string[]): ScreenNode =>
    names.reduceRight(
      (child, name) => node("group", name, `e${++refs}`, [child]),
      node("button", "Go", `e${++refs}`),
    );
  const button = (screen: ScreenNode[]) =>
    flatten(screen)
      .filter((row) => row.role === "button")
      .map((row) => locatableScreen(screen).has(row));
  // Every three of the first button's four ancestors also stand over a rival; without the last rival, three do.
  const crowd = [
    ["a", "b", "c", "d"],
    ["b", "c", "d"],
    ["a", "c", "d"],
    ["a", "b", "d"],
    ["a", "b", "c"],
  ].map(under);
  agree(crowd, "four ancestors");
  assert.deepEqual(button(crowd), [false, false, false, false, false]);
  agree(crowd.slice(0, 4), "three ancestors");
  assert.deepEqual(button(crowd.slice(0, 4)), [true, false, false, false]);
  // A chain the contract cannot carry is no chain: on the target, on an ancestor, and when a longer chain would fit.
  const long = "x".repeat(2001);
  assert.deepEqual(agree([node("button", long, "e1")], "name past the contract"), [false]);
  const scoped = [under([long]), under(["b"])];
  agree(scoped, "ancestor past the contract");
  assert.deepEqual(button(scoped), [false, true]);
  const shorter = [under([long, "b", "c"]), under(["b"]), under(["c"])];
  agree(shorter, "first chain past the contract");
  // Its `b` and `c` alone would tell it apart; the rivals sit under an ancestor it shares.
  assert.deepEqual(button(shorter), [false, false, false]);
  // The same subsequence reached through a repeated ancestor, and a rival nested in its like.
  agree(
    [
      node("group", "a", "e1", [node("group", "a", "e2", [node("button", "Go", "e3")])]),
      node("group", "a", "e4", [node("button", "Go", "e5", [node("button", "Go", "e6")])]),
    ],
    "repeated ancestors",
  );
  for (let seed = 1; seed <= 300; seed++) {
    const next = sequence(seed);
    let refs = 0;
    const grow = (depth: number): ScreenNode[] =>
      Array.from({ length: depth > 5 ? 0 : Math.floor(next() * 4) }, () => ({
        role: ["group", "button", "paragraph"][Math.floor(next() * 3)]!,
        name: ["", "", "a", "b"][Math.floor(next() * 4)]!,
        text: "",
        ...(next() < 0.85 ? { ref: `e${++refs}` } : {}),
        children: grow(depth + 1),
      }));
    agree(grow(0), `seed ${seed}`);
  }
});
test("a screen at depth 12 with 500 unnamed elements is weighed faster than the chain search covers a sample of it", () => {
  const next = sequence(4104);
  let refs = 0;
  const doors: ScreenNode[] = [];
  const screen = Array.from({ length: 90 }, (_, lane) => {
    let top: ScreenNode | undefined;
    for (let depth = 0; depth < 11; depth++) {
      const door: ScreenNode = {
        role: "group",
        // Every third lane is named at its outermost group, so some of the screen can be told apart.
        name:
          depth === 10 && lane % 3 === 0 ? `lane ${lane}` : ["", "a", "b"][Math.floor(next() * 3)]!,
        text: "",
        ref: `e${++refs}`,
        children: top ? [top] : [],
      };
      doors.push(door);
      top = door;
    }
    assert.ok(top);
    return top;
  });
  for (const door of doors.slice(0, 500))
    door.children.push({
      role: "paragraph",
      name: "",
      text: "",
      ref: `e${++refs}`,
      children: [],
    });
  assert.equal(flatten(screen).filter((row) => row.role === "paragraph").length, 500);
  const started = performance.now();
  const set = locatableScreen(screen);
  const weighed = performance.now() - started;
  // A quicker answer must not be a different one: the count, and every 25th node against the chain search.
  assert.equal(set.size, 111);
  let searched = 0;
  for (const [index, node] of flatten(screen).entries()) {
    if (index % 25) continue;
    const begun = performance.now();
    let chain = true;
    try {
      locateScreen(screen, node);
    } catch {
      chain = false;
    }
    searched += performance.now() - begun;
    assert.equal(set.has(node), chain, `node ${index}`);
  }
  // Searching every one of the 1,490 nodes costs about 25 times this sample of 60, so a weighing that falls
  // back to it loses this race; timed in the same process, a busy machine slows both sides alike.
  assert.ok(weighed < searched, `weighed in ${weighed}ms, searched 60 nodes in ${searched}ms`);
});
