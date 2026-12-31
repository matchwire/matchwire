// Acceptance tests for check-space-y-children.mjs: every reach the guard
// claims is witnessed with a red fixture, the scan set is a standing walk
// pinned by convention (not by spelling), the declared floor is pinned so a
// green cannot be mistaken for coverage, and the CLI's exit-code contract is
// exercised against a fixture root.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { UNREADABLE_SHAPES, parseSource } from "./js-source-view.mjs";
import {
  AXES,
  SCAN_ROOT,
  bareUtility,
  checkSpaceChildren,
  listScanFiles,
} from "./check-space-y-children.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO_ROOT, "scripts/check-space-y-children.mjs");

function makeRoot(t) {
  const root = mkdtempSync(join(tmpdir(), "space-y-children-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, SCAN_ROOT, "routes"), { recursive: true });
  mkdirSync(join(root, SCAN_ROOT, "components/ui"), { recursive: true });
  return root;
}

const write = (root, rel, text) => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};

const page = (body) => `export function Page() {\n  return (\n${body}\n  );\n}\n`;

const summary = (findings) => findings.map((f) => `${f.file}:${f.line} ${f.childTag} ${f.token}`);

// --- rule ---------------------------------------------------------------------

test("a direct child carrying m-0 under space-y is a finding; its own mb-* is clean", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    page('<div className="space-y-2"><p className="m-0" /><p className="mb-2" /></div>'),
  );
  assert.deepEqual(summary(checkSpaceChildren(root)), [`${SCAN_ROOT}/routes/a.tsx:3 p m-0`]);
});

test("mb-0 and my-0 cancel space-y the same way; mt-0 does not", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    page(
      '<div className="space-y-2"><p className="mb-0" /><p className="my-0" /><p className="mt-0" /></div>',
    ),
  );
  assert.deepEqual(
    checkSpaceChildren(root).map((f) => f.token),
    ["mb-0", "my-0"],
  );
});

test("the last child is a finding too — position is not read", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    page('<div className="space-y-2"><p className="mb-2" /><p className="m-0" /></div>'),
  );
  assert.equal(checkSpaceChildren(root).length, 1);
});

test("a token is matched whole: m-0.5 and mb-0.5 are not m-0", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    page('<div className="space-y-2"><p className="m-0.5" /><p className="mb-0.5" /></div>'),
  );
  assert.deepEqual(checkSpaceChildren(root), []);
});

test("space-x pairs with m-0 / mx-0 / mr-0 and ignores mb-0", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    page(
      '<div className="space-x-2"><i className="mr-0" /><i className="mx-0" /><i className="m-0" /><i className="mb-0" /></div>',
    ),
  );
  assert.deepEqual(
    checkSpaceChildren(root).map((f) => `${f.axis}:${f.token}`),
    ["x:mr-0", "x:mx-0", "x:m-0"],
  );
  assert.deepEqual(AXES.y.zero, ["m-0", "my-0", "mb-0"]);
  assert.deepEqual(AXES.x.zero, ["m-0", "mx-0", "mr-0"]);
});

test("space-y-reverse alone is not a parent", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    page('<div className="space-y-reverse"><p className="m-0" /><p /></div>'),
  );
  assert.deepEqual(checkSpaceChildren(root), []);
});

test("variant prefixes and the important marker are stripped; a negative space-y is a parent", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    page(
      '<div className="sm:space-y-3"><p className="md:mb-0" /><p className="!m-0" /><p className="dark:my-0!" /></div>',
    ) +
      page('<div className="-space-y-2"><p className="m-0" /><p />\n</div>').replace("Page", "Neg"),
  );
  assert.deepEqual(
    checkSpaceChildren(root).map((f) => `${f.parentClass} ${f.token}`),
    ["sm:space-y-3 mb-0", "sm:space-y-3 m-0", "sm:space-y-3 my-0", "-space-y-2 m-0"],
  );
  assert.equal(bareUtility("group-hover:dark:!mb-0"), "mb-0");
  // A selector variant aims at descendants, not the child: not a zero-margin child.
  assert.notEqual(bareUtility("[&>*]:m-0"), "m-0");
  assert.notEqual(bareUtility("*:mb-0"), "mb-0");
});

test("a grandchild is not a direct child — a nested m-0 is not a finding", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    page('<div className="space-y-2"><section><p className="m-0" /></section></div>'),
  );
  assert.deepEqual(checkSpaceChildren(root), []);
});

// --- reach: how a class list is resolved ---------------------------------------------------

test("cn(...) literals, template literal parts and a ternary's arms are read", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    page(
      '<div className={cn("space-y-2", x)}><p className={cn("text-body", open && "m-0")} /><p className={`text-body ${x} mb-0`} /><p className={open ? "my-0" : "mb-2"} /></div>',
    ),
  );
  assert.deepEqual(
    checkSpaceChildren(root).map((f) => f.token),
    ["m-0", "mb-0", "my-0"],
  );
});

test("a same-file string constant is resolved on both the parent and the child", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    'const SECTION = "space-y-3";\nconst HEADING = cn("m-0 font-bold", FOCUS);\n' +
      page("<section className={SECTION}><h2 className={HEADING} /></section>"),
  );
  assert.deepEqual(summary(checkSpaceChildren(root)), [`${SCAN_ROOT}/routes/a.tsx:5 h2 m-0`]);
});

test("an exported string constant reached through a relative import is resolved", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/components/classes.tsx`,
    'export const NOTE_CLASSES = "m-0 text-sub";\n',
  );
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    'import { NOTE_CLASSES } from "../components/classes";\n' +
      page('<div className="space-y-2"><p className={NOTE_CLASSES} /></div>'),
  );
  assert.deepEqual(
    checkSpaceChildren(root).map((f) => f.token),
    ["m-0"],
  );
});

test("conditional, &&, ?? and map() branches are expanded to their rendered elements", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    page(
      '<div className="space-y-2">{a ? <p className="m-0" /> : null}{b && <p className="mb-0" />}{c ?? <p className="my-0" />}{xs.map((x) => <li key={x} className="m-0" />)}{ys.map((y) => { if (y) return <li className="mb-0" />; return null; })}</div>',
    ),
  );
  assert.deepEqual(
    checkSpaceChildren(root).map((f) => `${f.childTag} ${f.token}`),
    ["p m-0", "p mb-0", "p my-0", "li m-0", "li mb-0"],
  );
});

test("a component's first JSX root is read, in the same file and through a relative import", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/components/ui/group.tsx`,
    'export function Group({ className }: { className?: string }) {\n  return <fieldset className={cn("m-0 flex", className)} />;\n}\n',
  );
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    'import { Group } from "../components/ui/group";\nconst Local = () => <p className="mb-0" />;\n' +
      page('<div className="space-y-2"><Group /><Local /></div>'),
  );
  assert.deepEqual(
    checkSpaceChildren(root).map((f) => `${f.childTag} ${f.token} via=${f.via}`),
    ["Group m-0 via=Group", "Local mb-0 via=Local"],
  );
});

test("a component's root is read past an early `return null` and never inside a function it declares", (t) => {
  const root = makeRoot(t);
  const component = (name, declaration, item, nav) =>
    `export function ${name}({ n }: { n: number }) {\n  if (n < 2) return null;\n  ${declaration} {\n    return <button className="${item}" />;\n  }\n  return <nav className="${nav}">{item()}</nav>;\n}\n`;
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    component("Zero", "const item = () =>", "flex", "m-0") +
      component("Clean", "function item()", "m-0", "flex") +
      page('<div className="space-y-2"><Zero n={2} /><Clean n={2} /></div>'),
  );
  assert.deepEqual(
    checkSpaceChildren(root).map((f) => `${f.childTag} ${f.token} via=${f.via}`),
    ["Zero m-0 via=Zero"],
  );
});

test("a fragment-rooted component contributes each element it renders", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/components/tab.tsx`,
    'export function Tab() {\n  return (\n    <>\n      <h2 className="m-0" />\n      <section className="space-y-3" />\n    </>\n  );\n}\n',
  );
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    `import { Tab } from "../components/tab";\n${page('<div className="space-y-6"><Tab /></div>')}`,
  );
  assert.deepEqual(
    checkSpaceChildren(root).map((f) => f.via),
    ["Tab"],
  );
});

// --- the declared floor ----------------------------------------------------------------------

test("floor: a component that returns no JSX element is not counted, even when its tree carries m-0", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/components/hooked.tsx`,
    'export function Hooked() {\n  const node = <p className="m-0" />;\n  return node;\n}\n',
  );
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    'import { Hooked } from "../components/hooked";\n' +
      page('<div className="space-y-2"><Hooked /></div>'),
  );
  assert.deepEqual(checkSpaceChildren(root), []);
});

test("floor: an arbitrary value is not a spelling this guard reads", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    page(
      '<div className="space-y-2"><p className="mb-[0px]" /><p className="[margin-bottom:0]" /><p /></div>',
    ),
  );
  assert.deepEqual(checkSpaceChildren(root), []);
});

test("floor: a children pass-through, a root class taken from props, and a template's ${} are not seen", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/components/wrap.tsx`,
    'export function Wrap({ children }: { children: React.ReactNode }) {\n  return <div className="space-y-2">{children}</div>;\n}\nexport function Root({ className }: { className: string }) {\n  return <p className={className} />;\n}\n',
  );
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    'import { Root, Wrap } from "../components/wrap";\n' +
      page(
        '<><Wrap><p className="m-0" /><p /></Wrap><div className="space-y-2"><Root className={cls} /><p className={`text-body ${cls}`} /><p /></div></>',
      ).replace("export function Page()", "export function Page({ cls }: { cls: string })"),
  );
  assert.deepEqual(checkSpaceChildren(root), []);
});

test("floor: a component reached through a non-relative specifier is not resolved", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/components/ui/group.tsx`,
    'export function Group() {\n  return <p className="m-0" />;\n}\n',
  );
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    'import { Group } from "~/components/ui/group";\n' +
      page('<div className="space-y-2"><Group /></div>'),
  );
  assert.deepEqual(checkSpaceChildren(root), []);
});

// --- scan set ---------------------------------------------------------------------------

test("the scan set is a standing walk of .tsx under the app root, test files excluded by convention", (t) => {
  const root = makeRoot(t);
  write(root, `${SCAN_ROOT}/routes/a.tsx`, page("<div />"));
  write(root, `${SCAN_ROOT}/routes/deep/er/b.tsx`, page("<div />"));
  write(
    root,
    `${SCAN_ROOT}/routes/a.test.tsx`,
    page('<div className="space-y-2"><p className="m-0" /></div>'),
  );
  write(root, `${SCAN_ROOT}/routes/c.ts`, "export const x = 1;\n");
  write(
    root,
    "apps/web/other/d.tsx",
    page('<div className="space-y-2"><p className="m-0" /></div>'),
  );
  assert.deepEqual(listScanFiles(root), [
    `${SCAN_ROOT}/routes/a.tsx`,
    `${SCAN_ROOT}/routes/deep/er/b.tsx`,
  ]);
  assert.deepEqual(checkSpaceChildren(root), []);
});

test("a file that is not TSX is refused by the parser, not answered over", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    "export function Page() {\n  return <div className=;\n}\n",
  );
  assert.throws(() => checkSpaceChildren(root), { name: "UnreadableSourceError" });
});

test("ADR-0197: every row of the SHARED refusal ledger is a refusal this lane reports or witnesses", (t) => {
  // This lane reads source through `js-source-view.mjs`, whose own suite pins
  // the shared ledger by identity, and it witnesses each row: row 2 through its own
  // walk (a refusal propagates, never becomes a skip), the other three through
  // the shared reader directly — the walk feeds only `.tsx` (row 1), nothing
  // outside a test may hand the reader a parser (row 3), and no `.mdx` is in
  // the scan set (row 4).
  const broken = makeRoot(t);
  write(
    broken,
    `${SCAN_ROOT}/routes/a.tsx`,
    "export function Page() {\n  return <div className=;\n}\n",
  );
  const witnesses = [
    () => parseSource("const a = 1;\n", `${SCAN_ROOT}/routes/fixture.txt`),
    () => checkSpaceChildren(broken),
    () => parseSource("const a = 1;\n", `${SCAN_ROOT}/routes/fixture.tsx`, { parse: () => ({}) }),
    () => parseSource("{ const a = 1; }\n", `${SCAN_ROOT}/routes/fixture.mdx`),
  ];
  assert.equal(witnesses.length, UNREADABLE_SHAPES.length);
  for (const [index, witness] of witnesses.entries()) {
    assert.throws(
      witness,
      (error) => error.message.includes(UNREADABLE_SHAPES[index]),
      `row ${index + 1}`,
    );
  }
});

// --- CLI ---------------------------------------------------------------------------------

test("the CLI exits 1 and names each finding on a red fixture root", (t) => {
  const root = makeRoot(t);
  write(
    root,
    `${SCAN_ROOT}/routes/a.tsx`,
    page('<div className="space-y-2"><p className="m-0" /></div>'),
  );
  const run = spawnSync(process.execPath, [SCRIPT, root], { encoding: "utf8" });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /routes\/a\.tsx:3 <div class="space-y-2">/);
  assert.match(run.stderr, /1 finding\(s\)/);
});
