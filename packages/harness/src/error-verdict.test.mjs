// error-verdict.mjs: the form of the pair an isolated reader of production
// errors hands out. The reading of the bytes and the grammar of the patch are
// `update-verdict.mjs`'s and are held to their emitter in its own suite; what
// stands here is what this form adds: its ten keys, the form of the five
// facts, its two verdicts and its directory's name.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import {
  ERROR_VERDICT_KEYS,
  errorPairName,
  readErrorVerdict,
  serializeErrorVerdict,
} from "./error-verdict.mjs";
import { REFUSAL_CODES } from "./update-verdict.mjs";

let parent;
let cases = 0;
before(() => {
  parent = mkdtempSync(join(tmpdir(), "mw-error-verdict-"));
});
after(() => rmSync(parent, { recursive: true, force: true }));

const BASE_SHA = "0123456789abcdef0123456789abcdef01234567";
const baseVerdict = (overrides = {}) => ({
  schema: "matchwire.error-verdict/1",
  queueRepository: "matchwire/matchwire-ee",
  queueIssue: 412,
  sentryId: "MATCHWIRE-WEB-1A2B",
  repository: "matchwire/matchwire",
  baseSha: BASE_SHA,
  verdict: "not-fixed",
  reason: "The cause is outside the copy.\nCheck the source.",
  patch: null,
  producedAt: "2026-12-20T00:00:00Z",
  ...overrides,
});
const patchRecord = (bytes) => ({
  file: "fix.patch",
  sha256: createHash("sha256").update(bytes).digest("hex"),
  bytes: bytes.length,
});
const fixedVerdict = (patch) => baseVerdict({ verdict: "fixed", patch: patchRecord(patch) });
/** A text section for one new file, as git writes it. */
const addSection = (path) =>
  `diff --git a/${path} b/${path}\nnew file mode 100644\nindex ${"0".repeat(40)}..${"1".repeat(40)}\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+x\n`;
const PATCH = Buffer.from(addSection("packages/schema/src/x.ts"), "latin1");

/**
 * Writes a pair and returns its directory. `text` replaces the serialized
 * verdict, `name` the directory's name.
 */
function seal(verdict, { patch, text, name } = {}) {
  cases += 1;
  const dir = join(
    parent,
    `case-${cases}`,
    name ?? errorPairName(verdict.queueIssue, verdict.baseSha),
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "verdict.json"), text ?? serializeErrorVerdict(verdict));
  if (patch !== undefined) writeFileSync(join(dir, "fix.patch"), patch);
  return dir;
}

function assertRefused(dir, code, reasonPattern) {
  const result = readErrorVerdict(dir);
  assert.equal(result.ok, false, `accepted: ${JSON.stringify(result.verdict)}`);
  assert.equal(result.code, code, result.reason);
  assert.ok(REFUSAL_CODES.includes(result.code));
  assert.doesNotMatch(result.reason, /[\r\n]/, "the reason is one line");
  if (reasonPattern) assert.match(result.reason, reasonPattern);
  assert.deepEqual(Object.keys(result), ["ok", "code", "reason"]);
}

test("not-fixed is read back as the ten keys in their order, with no patch", () => {
  assert.deepEqual(ERROR_VERDICT_KEYS, [
    "schema",
    "queueRepository",
    "queueIssue",
    "sentryId",
    "repository",
    "baseSha",
    "verdict",
    "reason",
    "patch",
    "producedAt",
  ]);
  const dir = seal(baseVerdict());
  assert.equal(dir.endsWith(`issue-412-${BASE_SHA}`), true);
  const result = readErrorVerdict(dir);
  assert.equal(result.ok, true, result.reason);
  assert.deepEqual(Object.keys(result), ["ok", "verdict", "patchBytes", "patchPaths"]);
  assert.deepEqual(Object.keys(result.verdict), ERROR_VERDICT_KEYS);
  assert.deepEqual(result.verdict, baseVerdict());
  assert.equal(result.patchBytes, null);
  assert.deepEqual(result.patchPaths, []);
  const shuffled = Object.fromEntries(Object.entries(baseVerdict()).reverse());
  assert.equal(serializeErrorVerdict(shuffled), serializeErrorVerdict(baseVerdict()));
});

test("the ten keys: one missing, one extra and a changed order are refused", () => {
  const { producedAt, ...missing } = baseVerdict();
  const { schema, ...rest } = baseVerdict();
  const { sentryId, ...noSentryId } = baseVerdict();
  const swapped = Object.fromEntries(
    Object.entries(baseVerdict()).map(([key, value], index, entries) =>
      key === "queueIssue"
        ? entries[index + 1]
        : key === "sentryId"
          ? entries[index - 1]
          : [key, value],
    ),
  );
  assert.deepEqual(Object.keys(swapped).slice(2, 4), ["sentryId", "queueIssue"]);
  for (const value of [
    missing,
    noSentryId,
    { ...baseVerdict(), note: "x" },
    { ...baseVerdict(), pullRequest: 7 },
    { ...rest, schema },
    swapped,
  ]) {
    const text = `${JSON.stringify(value, null, 2)}\n`;
    assertRefused(
      seal(baseVerdict(), { text }),
      "verdict-keys",
      /^the keys are not exactly schema, queueRepository, /,
    );
  }
  assert.equal(producedAt, baseVerdict().producedAt);
  assert.equal(sentryId, baseVerdict().sentryId);
});

test("each value has one form, and a value outside it is refused by its key's name", () => {
  const outside = {
    schema: ["matchwire.update-verdict/1", "matchwire.error-verdict/2", 1],
    queueRepository: ["matchwire-ee", "matchwire/matchwire-ee/x", "matchwire/..", 7],
    queueIssue: [0, -1, 1.5, "412", 2 ** 53],
    sentryId: [
      "MATCHWIRE",
      "matchwire-web-1a2b",
      "MATCHWIRE-WEB-",
      "-WEB-1",
      "A--B",
      "A-B\n",
      "MATCHWIRE WEB-1",
      `A-${"B".repeat(63)}`,
      "A-",
      4123,
    ],
    repository: ["matchwire", "matchwire/matchwire.git/x", ""],
    baseSha: [BASE_SHA.slice(1), BASE_SHA.toUpperCase(), `${BASE_SHA}0`, "main", "--upload-pack=x"],
    verdict: ["merge-as-is", "do-not-merge", "Fixed", "notfixed", "", null],
    reason: ["", "x".repeat(2001), `a${String.fromCodePoint(0x1b)}b`, 7],
    producedAt: ["2026-12-20", "2026-12-20T00:00:00.000Z", "2026-13-01T00:00:00Z"],
  };
  assert.deepEqual(
    Object.keys(outside),
    ERROR_VERDICT_KEYS.filter((key) => key !== "patch"),
  );
  for (const [key, values] of Object.entries(outside)) {
    for (const value of values) {
      const verdict = baseVerdict({ [key]: value });
      const name = `issue-412-${BASE_SHA}`;
      assertRefused(seal(verdict, { name }), "verdict-field", new RegExp(`^${key} is outside`));
    }
  }
  const accepted = [
    baseVerdict({ sentryId: "A-1" }),
    baseVerdict({ sentryId: `A-${"B".repeat(62)}` }),
    baseVerdict({ sentryId: "MATCHWIRE-WEB-EE-7" }),
    baseVerdict({ queueIssue: 1 }),
  ];
  for (const verdict of accepted) assert.equal(readErrorVerdict(seal(verdict)).ok, true);
});

test("the verdict and the patch go together: fixed without a patch, and not-fixed with one, are refused", () => {
  assertRefused(seal(fixedVerdict(PATCH)), "pair-mismatch");
  assertRefused(seal(baseVerdict({ verdict: "fixed" }), { patch: PATCH }), "pair-mismatch");
  assertRefused(seal(baseVerdict(), { patch: PATCH }), "pair-mismatch");
  assertRefused(seal(baseVerdict({ patch: patchRecord(PATCH) })), "pair-mismatch");
  assertRefused(
    seal(baseVerdict({ patch: patchRecord(PATCH) }), { patch: PATCH }),
    "pair-mismatch",
  );
  assert.equal(readErrorVerdict(seal(fixedVerdict(PATCH), { patch: PATCH })).ok, true);
});

test("the directory is named issue-<queueIssue>-<baseSha>, and no other name is read", () => {
  const names = [
    `issue-413-${BASE_SHA}`,
    `issue-412-${BASE_SHA.replace("0", "1")}`,
    `pr-412-${BASE_SHA}`,
    `issue-412-${BASE_SHA}-x`,
    "out",
  ];
  for (const name of names) {
    assertRefused(seal(baseVerdict(), { name }), "dir-name", /issue-<queueIssue>-<baseSha>$/);
  }
});
