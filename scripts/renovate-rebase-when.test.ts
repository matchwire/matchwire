// Renovate rebases a branch only when it conflicts, and the rule has one home:
// the top level of renovate.json (docs/decisions/0260). Left unset, Renovate
// rebases every automerge branch each time `main` moves, so a branch that
// cannot merge starts the whole pipeline on every merge. A scoped override
// would bring that back for one class of update and split the rule in two.
//
// Three spellings reach the same setting and all are held: the key itself, the
// two older keys Renovate still migrates into it, and a preset named in an
// `extends`. Presets are matched by the word "rebase" in their name, because
// their list is Renovate's, not ours; a preset that changes rebasing under a
// name that does not say so is outside this test.
//
// The check is a pure function over the parsed config so its failure modes are
// standing tests over fixtures, not a claim made once by hand.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "rebaseWhen";

/** Older keys Renovate migrates into `rebaseWhen`. */
const LEGACY_KEYS = ["rebaseStalePrs", "rebaseConflictedPrs"];

/** Every place the rebase rule is spelled, at any depth: `path` and what sits there. */
function homes(value: unknown, path = "$"): { path: string; what: string }[] {
  if (Array.isArray(value)) return value.flatMap((item, i) => homes(item, `${path}[${i}]`));
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => {
    const here = `${path}.${key}`;
    const found: { path: string; what: string }[] = [];
    if (key === KEY || LEGACY_KEYS.includes(key)) found.push({ path: here, what: key });
    if (key === "extends") {
      for (const preset of Array.isArray(child) ? child : [child]) {
        if (typeof preset === "string" && /rebase/i.test(preset)) {
          found.push({ path: here, what: `preset ${preset}` });
        }
      }
    }
    return [...found, ...homes(child, here)];
  });
}

function problems(config: unknown): string[] {
  const found: string[] = [];
  const top = (config as Record<string, unknown>)[KEY];
  if (top !== "conflicted") {
    found.push(`top-level ${KEY} is ${JSON.stringify(top)}, expected "conflicted"`);
  }
  for (const home of homes(config)) {
    if (home.path !== `$.${KEY}`) found.push(`${home.what} is also set at ${home.path}`);
  }
  return found;
}

const base = () => ({
  extends: ["config:best-practices"],
  rebaseWhen: "conflicted",
  vulnerabilityAlerts: { labels: ["security"] },
  lockFileMaintenance: { enabled: true },
  packageRules: [{ matchUpdateTypes: ["digest"], automerge: true }],
});

test("renovate.json rebases only on conflict, and says so in one place", () => {
  const config = JSON.parse(readFileSync(join(REPO_ROOT, "renovate.json"), "utf8"));
  assert.deepEqual(problems(config), []);
});

test("the fixture the failure cases start from is itself clean", () => {
  assert.deepEqual(problems(base()), []);
});

test("a missing top-level value is refused", () => {
  const { rebaseWhen: _dropped, ...config } = base();
  assert.deepEqual(problems(config), ['top-level rebaseWhen is undefined, expected "conflicted"']);
});

test("any other top-level value is refused", () => {
  for (const value of ["auto", "behind-base-branch", "never"]) {
    assert.deepEqual(problems({ ...base(), rebaseWhen: value }), [
      `top-level rebaseWhen is "${value}", expected "conflicted"`,
    ]);
  }
});

test("a second home is refused wherever it sits, even with the same value", () => {
  const inRule = base();
  inRule.packageRules[0] = { ...inRule.packageRules[0], rebaseWhen: "conflicted" } as never;
  assert.deepEqual(problems(inRule), ["rebaseWhen is also set at $.packageRules[0].rebaseWhen"]);

  for (const block of ["vulnerabilityAlerts", "lockFileMaintenance"] as const) {
    const config = { ...base(), [block]: { ...base()[block], rebaseWhen: "behind-base-branch" } };
    assert.deepEqual(problems(config), [`rebaseWhen is also set at $.${block}.rebaseWhen`]);
  }
});

test("an older key for the same setting is refused at the top level and in a rule", () => {
  for (const key of ["rebaseStalePrs", "rebaseConflictedPrs"]) {
    assert.deepEqual(problems({ ...base(), [key]: true }), [`${key} is also set at $.${key}`]);

    const inRule = base();
    inRule.packageRules[0] = { ...inRule.packageRules[0], [key]: true } as never;
    assert.deepEqual(problems(inRule), [`${key} is also set at $.packageRules[0].${key}`]);
  }
});

test("a preset that names rebasing is refused at the top level and in a rule", () => {
  const top = { ...base(), extends: ["config:best-practices", ":rebaseStalePrs"] };
  assert.deepEqual(problems(top), ["preset :rebaseStalePrs is also set at $.extends"]);

  const inRule = base();
  inRule.packageRules[0] = { ...inRule.packageRules[0], extends: [":disableRebaseStale"] } as never;
  assert.deepEqual(problems(inRule), [
    "preset :disableRebaseStale is also set at $.packageRules[0].extends",
  ]);
});
