import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  classifyScreenshotFailure,
  collectVrtDiffEntries,
  renderVrtDiffSummary,
  snapshotFromAttachmentName,
  VRT_NON_VISUAL_LINE,
  VRT_SUMMARY_BEGIN,
  VRT_SUMMARY_END,
  writeVrtDiffSummary,
} from "./vrt-diff-summary.ts";

// Every temp directory this file makes, removed once its tests are done.
const TEMP_DIRS: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}
after(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true });
});

const SCREENSHOT_ROOT = "/repo/apps/web-e2e/tests/vrt/__screenshots__";

/** The shapes Playwright 1.61 produces (`lib/matchers/expect.js`). */
const diffMessage = (name: string, pixels: number, ratio: string) =>
  `Screenshot comparison failed:\n\n  ${pixels} pixels (ratio ${ratio} of all image pixels) are different.\n\n  Snapshot: ${name}\n`;
const missingMessage = (committedName: string) =>
  `A snapshot doesn't exist at ${SCREENSHOT_ROOT}/${committedName}, writing actual.`;
const sizeMessage = (name: string) =>
  `Screenshot comparison failed:\n\n  Expected an image 1280px by 720px, received 1280px by 800px. 96000 pixels (ratio 0.11 of all image pixels) are different.\n\n  Snapshot: ${name}\n`;

const screenshotAttachments = (base: string) => [
  { name: `${base}-expected.png`, contentType: "image/png" },
  { name: `${base}-actual.png`, contentType: "image/png" },
  { name: `${base}-diff.png`, contentType: "image/png" },
];

const collect = (attachments: { name: string; contentType?: string }[], messages: string[]) =>
  collectVrtDiffEntries({
    attachments,
    errors: messages.map((message) => ({ message })),
    projectName: "desktop-light",
    platform: "linux",
  });

// --- a1: pixel diff -----------------------------------------------------------

test("a1 recovers status/pixels/ratio/snapshot from a pixel-diff failure", () => {
  const entries = collect(screenshotAttachments("page-brief"), [
    diffMessage("page-brief.png", 1234, "0.02"),
  ]);
  assert.deepEqual(entries, [
    {
      status: "diff",
      pixels: 1234,
      ratio: 0.02,
      snapshot: "page-brief-desktop-light-linux.png",
      note: null,
    },
  ]);
});

test("a1 tolerates the ANSI colouring Playwright puts on the failure header", () => {
  const esc = String.fromCharCode(27);
  const coloured = `${esc}[31mScreenshot comparison failed:${esc}[39m\n\n  77 pixels (ratio 0.01 of all image pixels) are different.\n`;
  assert.deepEqual(classifyScreenshotFailure(coloured), {
    status: "diff",
    pixels: 77,
    ratio: 0.01,
    note: null,
  });
});

// --- a2: missing baseline -----------------------------------------------------

test("a2 classifies a missing baseline as `new` and uses the resolved committed name", () => {
  const entries = collect(screenshotAttachments("page-new"), [
    missingMessage("page-new-desktop-light-linux.png"),
  ]);
  assert.deepEqual(entries, [
    {
      status: "new",
      pixels: null,
      ratio: null,
      snapshot: "page-new-desktop-light-linux.png",
      note: null,
    },
  ]);
});

// --- a3: size mismatch --------------------------------------------------------

test("a3 classifies a dimension mismatch as `size`, keeps both dimensions and the pixel count", () => {
  const entries = collect(screenshotAttachments("page-wide"), [sizeMessage("page-wide.png")]);
  assert.deepEqual(entries, [
    {
      status: "size",
      // Playwright concatenates the size and pixel bodies; losing the count
      // would sort the most-moved shot to the bottom of the table.
      pixels: 96000,
      ratio: 0.11,
      snapshot: "page-wide-desktop-light-linux.png",
      note: "expected 1280x720, received 1280x800",
    },
  ]);
});

// --- a4: unparsed still names the snapshot ------------------------------------

test("a4 falls back to `unparsed` on unknown prose and still names the snapshot", () => {
  const entries = collect(screenshotAttachments("page-mystery"), [
    "Screenshot comparison failed:\n\n  a future Playwright phrasing nobody parsed.\n\n  Snapshot: page-mystery.png\n",
  ]);
  assert.deepEqual(entries, [
    {
      status: "unparsed",
      pixels: null,
      ratio: null,
      snapshot: "page-mystery-desktop-light-linux.png",
      note: null,
    },
  ]);
});

test("a4 names the snapshot even when no error body can be attributed at all", () => {
  const entries = collect(screenshotAttachments("page-orphan"), []);
  assert.deepEqual(entries, [
    {
      status: "unparsed",
      pixels: null,
      ratio: null,
      snapshot: "page-orphan-desktop-light-linux.png",
      note: null,
    },
  ]);
});

test("a4 attributes each body to its own snapshot when one name is a prefix of another", () => {
  // `updateSnapshots: "missing"` raises a SOFT error, so one test can carry two
  // missing-baseline bodies. A bare-prefix match would give both rows the same
  // snapshot and lose one.
  const entries = collect(
    [...screenshotAttachments("page-org"), ...screenshotAttachments("page-org-calendar")],
    [
      missingMessage("page-org-calendar-desktop-light-linux.png"),
      missingMessage("page-org-desktop-light-linux.png"),
    ],
  );
  assert.deepEqual(entries.map((entry) => entry.snapshot).sort(), [
    "page-org-calendar-desktop-light-linux.png",
    "page-org-desktop-light-linux.png",
  ]);
});

test("a4 rebuilds the committed name from any attachment suffix", () => {
  for (const suffix of ["actual", "diff", "expected", "previous"]) {
    assert.equal(
      snapshotFromAttachmentName(`sg-card-${suffix}.png`, "mobile-dark", "linux"),
      "sg-card-mobile-dark-linux.png",
    );
  }
  assert.equal(snapshotFromAttachmentName("trace.zip", "mobile-dark", "linux"), null);
});

// --- a5: non-visual failure ---------------------------------------------------

test("a5 emits the non-visual line when a failure carries no screenshot attachment", () => {
  const entries = collect(
    [{ name: "trace.zip", contentType: "application/zip" }],
    ["ZodError: invalid seed payload"],
  );
  assert.deepEqual(entries, []);
  const block = renderVrtDiffSummary(entries, { hasFailures: true });
  assert.equal(block, [VRT_SUMMARY_BEGIN, VRT_NON_VISUAL_LINE, VRT_SUMMARY_END].join("\n"));
});

// --- a6: deterministic ordering + markers -------------------------------------

test("a6 orders rows by pixels desc then snapshot asc, inside the two markers", () => {
  const entries = [
    ...collect(screenshotAttachments("page-b"), [diffMessage("page-b.png", 10, "0.01")]),
    ...collect(screenshotAttachments("page-a"), [diffMessage("page-a.png", 900, "0.09")]),
    ...collect(screenshotAttachments("page-z"), [missingMessage("page-z-desktop-light-linux.png")]),
    ...collect(screenshotAttachments("page-c"), [diffMessage("page-c.png", 10, "0.01")]),
  ];
  const block = renderVrtDiffSummary(entries, { hasFailures: true });
  assert.ok(block);
  const lines = block.split("\n");
  assert.equal(lines[0], VRT_SUMMARY_BEGIN);
  assert.equal(lines.at(-1), VRT_SUMMARY_END);
  assert.match(lines[1] ?? "", /^status\s+pixels\s+ratio\s+snapshot$/);
  assert.deepEqual(
    lines.slice(2, -1).map((line) => line.trim().split(/\s+/)),
    [
      ["diff", "900", "0.09", "page-a-desktop-light-linux.png"],
      ["diff", "10", "0.01", "page-b-desktop-light-linux.png"],
      ["diff", "10", "0.01", "page-c-desktop-light-linux.png"],
      ["new", "-", "-", "page-z-desktop-light-linux.png"],
    ],
  );
  // Re-rendering a shuffled input yields byte-identical output.
  assert.equal(renderVrtDiffSummary([...entries].reverse(), { hasFailures: true }), block);
});

// --- a7: GITHUB_STEP_SUMMARY --------------------------------------------------

test("a7 appends the same table to GITHUB_STEP_SUMMARY, and writes nothing when unset", () => {
  const block = renderVrtDiffSummary(
    collect(screenshotAttachments("page-brief"), [diffMessage("page-brief.png", 1234, "0.02")]),
    { hasFailures: true },
  );
  assert.ok(block);

  const summaryPath = join(makeTempDir("mw-vrt-summary-"), "summary.md");
  writeFileSync(summaryPath, "existing\n", "utf8");
  const stdout: string[] = [];
  writeVrtDiffSummary(block, { write: (text) => stdout.push(text), stepSummaryPath: summaryPath });
  const written = readFileSync(summaryPath, "utf8");
  assert.ok(written.startsWith("existing\n"), "appends rather than truncates");
  assert.ok(written.includes(block), "the job summary carries the same table");
  assert.deepEqual(stdout, [`${block}\n`]);

  // The production path takes no options and reads the env var — exercise it,
  // then unset and prove the SAME file stops growing.
  const envPath = join(makeTempDir("mw-vrt-summary-"), "summary.md");
  writeFileSync(envPath, "", "utf8");
  const original = process.env.GITHUB_STEP_SUMMARY;
  try {
    process.env.GITHUB_STEP_SUMMARY = envPath;
    writeVrtDiffSummary(block, { write: () => {} });
    const appended = readFileSync(envPath, "utf8");
    assert.ok(appended.includes(block), "the env-var path is the one the reporter uses");

    delete process.env.GITHUB_STEP_SUMMARY;
    writeVrtDiffSummary(block, { write: () => {} });
    assert.equal(readFileSync(envPath, "utf8"), appended, "writes nothing when unset");
  } finally {
    if (original === undefined) delete process.env.GITHUB_STEP_SUMMARY;
    else process.env.GITHUB_STEP_SUMMARY = original;
  }
});

// --- a8: silent on green ------------------------------------------------------

test("a8 emits no block at all when the run had no failures", () => {
  assert.equal(renderVrtDiffSummary([], { hasFailures: false }), null);
});

// --- drift guard: the reconstruction mirrors the config's path template -------

test("the snapshot path template the reconstruction assumes is the one in the config", () => {
  // Read by value in a child: importing the config patches this process's
  // http Agent (`releaseIdleSocketsBeforeTheServerCloses`).
  const probe = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import config from ${JSON.stringify(new URL("../playwright.vrt.config.ts", import.meta.url).href)};
      process.stdout.write(JSON.stringify(config.snapshotPathTemplate));`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
  const template = JSON.parse(probe.stdout) as string;
  const directory = "{testDir}/__screenshots__/";
  assert.ok(template.startsWith(directory), template);
  const named = template
    .slice(directory.length)
    .replace("{arg}", "sg-card")
    .replace("{projectName}", "mobile-dark")
    .replace("{platform}", "linux")
    .replace("{ext}", ".png");
  assert.equal(snapshotFromAttachmentName("sg-card-actual.png", "mobile-dark", "linux"), named);
});
