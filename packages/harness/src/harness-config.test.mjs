// The consumer-side config reader (docs/decisions/0250): no file means the
// public defaults; a file is validated by key and type, named in every error,
// and laid over them; the module itself imports only node: built-ins so the
// hooks' copy can run before an install. The hook-side keys `launcher`,
// `stopGate` and `formatters` are pinned here too, as are the bin-side
// `worktree` and `repository`, the scheduled runs' `schedules`, the PR
// watcher's `watch`, the filing rule's `filing`, and the ledger's `ledger`.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AGENTS_MD_BYTE_BUDGET,
  DOMAIN_CONVENTIONS_DOC,
  PRODUCT_CANON_DOC,
} from "./agent-views.mjs";
import {
  HARNESS_CONFIG_DEFAULTS,
  HARNESS_CONFIG_FILE,
  loadHarnessConfig,
  resolveHarnessConfig,
  schedulesOf,
} from "./harness-config.mjs";

const MODULE = fileURLToPath(new URL("./harness-config.mjs", import.meta.url));

/** A fresh root per config: the ESM loader caches a module by path. */
const rootWith = (t, source) => {
  const dir = mkdtempSync(join(tmpdir(), "harness-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (source !== undefined) writeFileSync(join(dir, HARNESS_CONFIG_FILE), source);
  return dir;
};
const exporting = (value) => `export default ${JSON.stringify(value, null, 2)};\n`;

test("no file resolves to the defaults, which are the public tree's own values", async (t) => {
  const config = await loadHarnessConfig(rootWith(t));
  assert.deepEqual(config, HARNESS_CONFIG_DEFAULTS);
  assert.equal(HARNESS_CONFIG_FILE, "harness.config.mjs");
  // The budget's exported constants ARE these defaults, one home for the number.
  assert.equal(config.agentViews.agentsMdByteBudget, AGENTS_MD_BYTE_BUDGET);
  assert.deepEqual(config.agentViews.agentsMdPointers, [DOMAIN_CONVENTIONS_DOC, PRODUCT_CANON_DOC]);
  assert.equal(config.launcher, "");
  assert.deepEqual(config.stopGate, {
    checks: [
      { key: "agents", command: "pnpm agents:check" },
      { key: "lint", command: "pnpm run lint" },
      { key: "typecheck", command: "pnpm run typecheck" },
    ],
    fixedTextReserve: 800,
  });
  assert.deepEqual(config.formatters, [
    { extensions: ["md", "yml", "yaml"], command: "pnpm exec prettier --write --ignore-unknown" },
    { command: "pnpm exec biome format --write --files-ignore-unknown=true" },
  ]);
  assert.deepEqual(config.worktree, { prefix: "matchwire-", carryOver: [".env"] });
  assert.equal(config.repository, null);
  assert.deepEqual(config.schedules, { taskPrefix: "mw-", entries: {} });
  // The quiet notice names no program by default: where it goes is each
  // repository's own choice.
  assert.deepEqual(config.watch, { quietNotice: { afterMinutes: 60, command: null } });
  // No repository has a step that applies an error reader's pair by default.
  assert.deepEqual(config.errorReader, { repository: null });
  // No repository names a project for bugs of the application by default.
  assert.deepEqual(config.filing, { bugLabel: null });
  // No repository lets a `done` line name a pull request of another one by default.
  assert.deepEqual(config.ledger, { pullRequestRepositories: [] });
  assert.deepEqual(config.mainReds, { unfiledWorkflows: [] });
  // A caller may mutate what it gets; the defaults stay frozen.
  config.agentViews.agentsMdPointers.push("x");
  assert.deepEqual(HARNESS_CONFIG_DEFAULTS.agentViews.agentsMdPointers, [
    DOMAIN_CONVENTIONS_DOC,
    PRODUCT_CANON_DOC,
  ]);
});

test("every default spelled out resolves to the same values as no file", async (t) => {
  const explicit = await loadHarnessConfig(
    rootWith(
      t,
      exporting({
        agentViews: {
          agentsMdByteBudget: 24_576,
          agentsMdPointers: ["docs/domain-conventions.md", "docs/product-canon.md"],
        },
        launcher: "",
        stopGate: {
          checks: [
            { key: "agents", command: "pnpm agents:check" },
            { key: "lint", command: "pnpm run lint" },
            { key: "typecheck", command: "pnpm run typecheck" },
          ],
          fixedTextReserve: 800,
        },
        formatters: [
          {
            extensions: ["md", "yml", "yaml"],
            command: "pnpm exec prettier --write --ignore-unknown",
          },
          { command: "pnpm exec biome format --write --files-ignore-unknown=true" },
        ],
        worktree: { prefix: "matchwire-", carryOver: [".env"] },
        repository: null,
        learning: { artifactNaming: "any", storeBytes: null, targets: null },
        schedules: { taskPrefix: "mw-", entries: {} },
        watch: { quietNotice: { afterMinutes: 60, command: null } },
        errorReader: { repository: null },
        filing: { bugLabel: null },
        ledger: { pullRequestRepositories: [] },
        mainReds: { unfiledWorkflows: [] },
      }),
    ),
  );
  assert.deepEqual(explicit, await loadHarnessConfig(rootWith(t)));
});

test("a partial config fills every other key from the defaults", async (t) => {
  const config = await loadHarnessConfig(
    rootWith(t, exporting({ agentViews: { agentsMdPointers: ["docs/mine.md"] } })),
  );
  assert.deepEqual(config, {
    ...HARNESS_CONFIG_DEFAULTS,
    agentViews: { ...HARNESS_CONFIG_DEFAULTS.agentViews, agentsMdPointers: ["docs/mine.md"] },
  });
  const mapped = await loadHarnessConfig(rootWith(t, exporting({ launcher: "mise exec --" })));
  assert.equal(mapped.launcher, "mise exec --");
  assert.deepEqual(mapped.agentViews, HARNESS_CONFIG_DEFAULTS.agentViews);
  const empty = await loadHarnessConfig(rootWith(t, exporting({})));
  assert.deepEqual(empty, HARNESS_CONFIG_DEFAULTS);
});

test("an unknown key, a wrong type and a non-object export are errors naming the file and the key", async (t) => {
  const rejects = async (source, pattern) => {
    await assert.rejects(loadHarnessConfig(rootWith(t, source)), (error) => {
      assert.match(error.message, /^harness\.config\.mjs: /, source);
      assert.match(error.message, pattern, source);
      return true;
    });
  };
  // The whole list of known keys: a key the reader gains or loses is red here.
  await rejects(
    exporting({ install: "pnpm install" }),
    /unknown key install \(known: agentViews, launcher, stopGate, formatters, worktree, repository, learning, schedules, watch, errorReader, filing, ledger, mainReds\)$/,
  );
  await rejects(exporting({ agentViews: { when: ["stack"] } }), /unknown key agentViews\.when/);
  await rejects(
    exporting({ agentViews: { agentsMdByteBudget: "24576" } }),
    /agentViews\.agentsMdByteBudget must be a positive integer, got "24576"/,
  );
  await rejects(exporting({ agentViews: { agentsMdByteBudget: 0 } }), /agentsMdByteBudget/);
  await rejects(
    exporting({ agentViews: { agentsMdPointers: [1] } }),
    /agentViews\.agentsMdPointers must be a list of strings/,
  );
  await rejects(exporting({ agentViews: [] }), /agentViews must be an object/);
  await rejects(exporting([]), /default export must be an object, got \[\]/);
  await rejects(exporting(null), /default export must be an object, got null/);
  await rejects("export const agentViews = {};\n", /no default export/);
  await rejects("export default () => ({});\n", /default export must be an object/);
  // The same validator, without a file: a hook or bin may hand it a value.
  assert.throws(
    () => resolveHarnessConfig({ agentViews: { agentsMdByteBudget: -1 } }),
    /agentViews\.agentsMdByteBudget must be a positive integer/,
  );
});

test("`launcher` alone lays over the defaults; a wrong type is an error naming the key", async (t) => {
  const launched = await loadHarnessConfig(rootWith(t, exporting({ launcher: "mise exec --" })));
  assert.deepEqual(launched, { ...HARNESS_CONFIG_DEFAULTS, launcher: "mise exec --" });
  const rejects = async (source, pattern) => {
    await assert.rejects(loadHarnessConfig(rootWith(t, source)), (error) => {
      assert.match(error.message, /^harness\.config\.mjs: /, source);
      assert.match(error.message, pattern, source);
      return true;
    });
  };
  await rejects(exporting({ launcher: 1 }), /launcher must be a string, got 1$/);
  await rejects(
    exporting({ launcher: ["mise", "exec"] }),
    /launcher must be a string, got \["mise","exec"\]$/,
  );
  assert.throws(
    () => resolveHarnessConfig({ launcher: null }),
    /launcher must be a string, got null/,
  );
});

test("`stopGate` and `formatters` — tables laid over the defaults, and every malformed row an error naming it", async (t) => {
  // site's table: a format check first, and a wider reserve.
  const site = await loadHarnessConfig(
    rootWith(
      t,
      exporting({
        stopGate: {
          checks: [
            { key: "format", command: "pnpm run format:check" },
            { key: "lint", command: "pnpm run lint -- --max-warnings 0" },
          ],
          fixedTextReserve: 1000,
        },
      }),
    ),
  );
  assert.deepEqual(site.stopGate, {
    checks: [
      { key: "format", command: "pnpm run format:check" },
      { key: "lint", command: "pnpm run lint -- --max-warnings 0" },
    ],
    fixedTextReserve: 1000,
  });
  assert.deepEqual(site.formatters, HARNESS_CONFIG_DEFAULTS.formatters);
  assert.equal(site.launcher, "");
  const reserveOnly = await loadHarnessConfig(
    rootWith(t, exporting({ stopGate: { fixedTextReserve: 1000 } })),
  );
  assert.deepEqual(reserveOnly.stopGate.checks, HARNESS_CONFIG_DEFAULTS.stopGate.checks);
  assert.equal(reserveOnly.stopGate.fixedTextReserve, 1000);
  // infra's table: tofu for the HCL family, prettier for everything else.
  const infra = await loadHarnessConfig(
    rootWith(
      t,
      exporting({
        formatters: [
          { extensions: ["tf", "tfvars", "hcl"], command: "tofu fmt" },
          { command: "pnpm exec prettier --write" },
        ],
      }),
    ),
  );
  assert.deepEqual(infra.formatters, [
    { extensions: ["tf", "tfvars", "hcl"], command: "tofu fmt" },
    { command: "pnpm exec prettier --write" },
  ]);
  assert.deepEqual(infra.stopGate, HARNESS_CONFIG_DEFAULTS.stopGate);
  const onlyTf = await loadHarnessConfig(
    rootWith(t, exporting({ formatters: [{ extensions: ["tf"], command: "tofu fmt" }] })),
  );
  assert.deepEqual(onlyTf.formatters, [{ extensions: ["tf"], command: "tofu fmt" }]);

  const rejects = async (source, pattern) => {
    await assert.rejects(loadHarnessConfig(rootWith(t, source)), (error) => {
      assert.match(error.message, /^harness\.config\.mjs: /, source);
      assert.match(error.message, pattern, source);
      return true;
    });
  };
  const checks = (rows) => exporting({ stopGate: { checks: rows } });
  await rejects(checks([{ key: "Format", command: "x" }]), /stopGate\.checks\[0\]\.key must match/);
  await rejects(
    checks([{ key: "format-check", command: "x" }]),
    /stopGate\.checks\[0\]\.key must match \/\^\[a-z\]\[a-z0-9\]\*\$\/ \(it names the seam MW_STOP_GATE_<KEY>_CMD\), got "format-check"/,
  );
  await rejects(
    checks([
      { key: "lint", command: "x" },
      { key: "lint", command: "y" },
    ]),
    /stopGate\.checks\[1\]\.key "lint" is already a check/,
  );
  await rejects(checks([]), /stopGate\.checks must be a non-empty list of \{ key, command \}/);
  await rejects(checks("pnpm run lint"), /stopGate\.checks must be a non-empty list/);
  await rejects(checks(["pnpm run lint"]), /stopGate\.checks\[0\] must be an object/);
  await rejects(
    checks([{ key: "lint" }]),
    /stopGate\.checks\[0\]\.command must be a non-empty string, got undefined/,
  );
  // Blank is empty too: the hook splits the command on whitespace and would
  // spawn nothing.
  await rejects(
    checks([{ key: "lint", command: " \t " }]),
    /stopGate\.checks\[0\]\.command must be a non-empty string, got " \\t "$/,
  );
  await rejects(
    checks([{ key: "lint", command: "x", cmd: "y" }]),
    /unknown key stopGate\.checks\[0\]\.cmd \(known: key, command\)$/,
  );
  await rejects(
    exporting({ stopGate: { fixedTextReserve: 0 } }),
    /stopGate\.fixedTextReserve must be a positive integer, got 0/,
  );
  await rejects(
    exporting({ stopGate: { fixedTextReserve: "800" } }),
    /stopGate\.fixedTextReserve must be a positive integer, got "800"/,
  );
  await rejects(exporting({ stopGate: { foo: 1 } }), /unknown key stopGate\.foo/);
  await rejects(exporting({ stopGate: [] }), /stopGate must be an object/);
  const formatters = (rows) => exporting({ formatters: rows });
  await rejects(
    formatters([{ extensions: [".tf"], command: "x" }]),
    /formatters\[0\]\.extensions must be lower-case extensions without the dot, got "\.tf"/,
  );
  await rejects(
    formatters([{ extensions: ["TF"], command: "x" }]),
    /formatters\[0\]\.extensions must be lower-case extensions without the dot, got "TF"/,
  );
  await rejects(
    formatters([{ extensions: [], command: "x" }]),
    /formatters\[0\]\.extensions must name at least one extension/,
  );
  await rejects(
    formatters([{ command: "x" }, { extensions: ["tf"], command: "y" }]),
    /formatters\[0\] has no extensions, so it takes every file and the rows after it never run; put it last/,
  );
  await rejects(
    formatters([
      { extensions: ["tf"], command: "x" },
      { extensions: ["hcl", "tf"], command: "y" },
    ]),
    /formatters\[1\]\.extensions names "tf", which an earlier row already takes, so this row would never see it/,
  );
  await rejects(
    formatters([]),
    /formatters must be a non-empty list of \{ extensions\?, command \}/,
  );
  await rejects(formatters({ tf: "tofu fmt" }), /formatters must be a non-empty list/);
  await rejects(
    formatters([{ extensions: ["tf"] }]),
    /formatters\[0\]\.command must be a non-empty string, got undefined/,
  );
  await rejects(
    formatters([{ extensions: "tf", command: "x" }]),
    /formatters\[0\]\.extensions must be a list of strings/,
  );
  await rejects(formatters(["tofu fmt"]), /formatters\[0\] must be an object/);
  await rejects(
    formatters([{ command: "x", when: "always" }]),
    /unknown key formatters\[0\]\.when \(known: extensions, command\)/,
  );
});

test("the config file is imported by its file URL, and a config that imports a package fails saying it cannot have dependencies", async (t) => {
  // The one dynamic import is the config file itself, by file URL.
  assert.match(readFileSync(MODULE, "utf8"), /await import\(pathToFileURL\(path\)\.href\)/);
  await assert.rejects(
    loadHarnessConfig(
      rootWith(
        t,
        'import { x } from "@matchwire/no-such-package";\nexport default { launcher: x };\n',
      ),
    ),
    /^Error: harness\.config\.mjs cannot have dependencies — it is read before the install/,
  );
  // A file that fails for another reason keeps its own reason, behind the file's name.
  await assert.rejects(loadHarnessConfig(rootWith(t, "export default {\n")), (error) => {
    assert.match(error.message, /^harness\.config\.mjs: /);
    assert.doesNotMatch(error.message, /cannot have dependencies/);
    assert.ok(error.cause instanceof SyntaxError);
    return true;
  });
});

test("`worktree` and `repository` — a prefix alone keeps the default carry-over list, an empty list and an owner/repo pass, and every malformed value is an error naming the key", async (t) => {
  const prefixed = await loadHarnessConfig(
    rootWith(t, exporting({ worktree: { prefix: "matchwire-ee-" } })),
  );
  assert.deepEqual(prefixed, {
    ...HARNESS_CONFIG_DEFAULTS,
    worktree: { prefix: "matchwire-ee-", carryOver: [".env"] },
  });
  const bare = await loadHarnessConfig(rootWith(t, exporting({ worktree: { carryOver: [] } })));
  assert.deepEqual(bare.worktree, { prefix: "matchwire-", carryOver: [] });
  const listed = await loadHarnessConfig(
    rootWith(
      t,
      exporting({
        worktree: {
          carryOver: [".env", "environments/dev/.tofu-env.sh", ".claude/settings.local.json"],
        },
      }),
    ),
  );
  assert.deepEqual(listed.worktree.carryOver, [
    ".env",
    "environments/dev/.tofu-env.sh",
    ".claude/settings.local.json",
  ]);
  const named = await loadHarnessConfig(
    rootWith(t, exporting({ repository: "matchwire/matchwire-ee" })),
  );
  assert.deepEqual(named, { ...HARNESS_CONFIG_DEFAULTS, repository: "matchwire/matchwire-ee" });
  // An explicit null is the default, so a config spelling it resolves equal to none.
  const nulled = await loadHarnessConfig(rootWith(t, exporting({ repository: null })));
  assert.deepEqual(nulled, HARNESS_CONFIG_DEFAULTS);

  const rejects = async (source, pattern) => {
    await assert.rejects(loadHarnessConfig(rootWith(t, source)), (error) => {
      assert.match(error.message, /^harness\.config\.mjs: /, source);
      assert.match(error.message, pattern, source);
      return true;
    });
  };
  await rejects(
    exporting({ worktree: { prefix: "" } }),
    /worktree\.prefix must be a non-empty string, got ""$/,
  );
  await rejects(
    exporting({ worktree: { prefix: "a/b" } }),
    /worktree\.prefix must match \/\^\[A-Za-z0-9\._-\]\+\$\/ .*got "a\/b"$/,
  );
  await rejects(
    exporting({ worktree: { prefix: 1 } }),
    /worktree\.prefix must be a non-empty string, got 1$/,
  );
  await rejects(
    exporting({ worktree: { carryOver: ".env" } }),
    /worktree\.carryOver must be a list of strings, got "\.env"$/,
  );
  await rejects(
    exporting({ worktree: { carryOver: [""] } }),
    /worktree\.carryOver must not hold an empty path$/,
  );
  await rejects(
    exporting({ worktree: { carryOver: ["/etc/x"] } }),
    /worktree\.carryOver paths are relative to the repository root, got "\/etc\/x"$/,
  );
  await rejects(
    exporting({ worktree: { carryOver: ["../x"] } }),
    /worktree\.carryOver paths must stay inside the repository \(no "\.\." segment\), got "\.\.\/x"$/,
  );
  await rejects(
    exporting({ worktree: { carryOver: [".env", ".env"] } }),
    /worktree\.carryOver lists "\.env" twice$/,
  );
  // One spelling per file, so `./.env` cannot slip past the `.env` block rule.
  for (const spelled of ["./.env", " .env", ".env/", "a//b", "a/./b"]) {
    await rejects(
      exporting({ worktree: { carryOver: [spelled] } }),
      /worktree\.carryOver paths are spelled plainly/,
    );
  }
  await rejects(
    exporting({ worktree: { foo: 1 } }),
    /unknown key worktree\.foo \(known: prefix, carryOver\)$/,
  );
  await rejects(exporting({ worktree: [] }), /worktree must be an object$/);
  await rejects(
    exporting({ repository: "matchwire" }),
    /repository must be "<owner>\/<repo>", got "matchwire"$/,
  );
  await rejects(exporting({ repository: "" }), /repository must be a non-empty string, got ""$/);
  await rejects(
    exporting({ repository: "a/b/c" }),
    /repository must be "<owner>\/<repo>", got "a\/b\/c"$/,
  );
  for (const dotted of ["../..", "./x", "x/."]) {
    await rejects(exporting({ repository: dotted }), /repository must be "<owner>\/<repo>"/);
  }
  await rejects(exporting({ repository: 5 }), /repository must be a non-empty string, got 5$/);
  // `errorReader.repository` takes the same two forms and names its own key.
  const target = await loadHarnessConfig(
    rootWith(t, exporting({ errorReader: { repository: "matchwire/matchwire" } })),
  );
  assert.deepEqual(target, {
    ...HARNESS_CONFIG_DEFAULTS,
    errorReader: { repository: "matchwire/matchwire" },
  });
  for (const none of [{ errorReader: {} }, { errorReader: { repository: null } }]) {
    assert.deepEqual(
      await loadHarnessConfig(rootWith(t, exporting(none))),
      HARNESS_CONFIG_DEFAULTS,
    );
  }
  await rejects(
    exporting({ errorReader: { repository: "matchwire" } }),
    /errorReader\.repository must be "<owner>\/<repo>", got "matchwire"$/,
  );
  await rejects(
    exporting({ errorReader: { repository: 5 } }),
    /errorReader\.repository must be a non-empty string, got 5$/,
  );
  await rejects(
    exporting({ errorReader: { repo: "a/b" } }),
    /unknown key errorReader\.repo \(known: repository\)$/,
  );
  await rejects(exporting({ errorReader: "a/b" }), /errorReader must be an object$/);
  // The same validator, without a file: a bin may hand it a value.
  assert.throws(
    () => resolveHarnessConfig({ worktree: { prefix: "x y" } }),
    /worktree\.prefix must match/,
  );
});

test("`learning` — absent is the public behaviour, a consumer's values lay over it, and an unknown key, a wrong type or an uncompilable pattern is an error naming the file and the key", async (t) => {
  const absent = await loadHarnessConfig(rootWith(t, exporting({})));
  assert.deepEqual(absent.learning, { artifactNaming: "any", storeBytes: null, targets: null });
  const tightened = await loadHarnessConfig(
    rootWith(
      t,
      exporting({
        learning: {
          artifactNaming: "material",
          storeBytes: 64 * 1024 * 1024,
          targets: { allow: ["AGENTS.md", "agents/"], denyNamePatterns: ["\\.tfvars(?:\\.|$)"] },
        },
      }),
    ),
  );
  assert.deepEqual(tightened, {
    ...HARNESS_CONFIG_DEFAULTS,
    learning: {
      artifactNaming: "material",
      storeBytes: 67_108_864,
      // A deny list a consumer leaves out is empty, never absent.
      targets: {
        allow: ["AGENTS.md", "agents/"],
        denySegments: [],
        denySegmentPrefixes: [],
        denyNamePatterns: ["\\.tfvars(?:\\.|$)"],
        denyNameWords: [],
      },
    },
  });
  // One key alone lays over the other two defaults; an explicit null is the default.
  assert.deepEqual(resolveHarnessConfig({ learning: { storeBytes: 1 } }).learning, {
    artifactNaming: "any",
    storeBytes: 1,
    targets: null,
  });
  assert.deepEqual(
    resolveHarnessConfig({ learning: { storeBytes: null, targets: null } }).learning,
    HARNESS_CONFIG_DEFAULTS.learning,
  );

  const rejects = (learning, pattern) =>
    assert.throws(
      () => resolveHarnessConfig({ learning }),
      (error) => {
        assert.match(error.message, /^harness\.config\.mjs: /);
        assert.match(error.message, /learning/);
        assert.match(error.message, pattern);
        return true;
      },
    );
  rejects("material", /learning must be an object$/);
  rejects(
    { naming: "material" },
    /unknown key learning\.naming \(known: artifactNaming, storeBytes, targets\)$/,
  );
  rejects(
    { artifactNaming: "digest" },
    /learning\.artifactNaming must be one of "any", "material", got "digest"$/,
  );
  rejects({ storeBytes: 0 }, /learning\.storeBytes must be a positive integer, got 0$/);
  rejects({ storeBytes: "64MiB" }, /learning\.storeBytes must be a positive integer/);
  rejects(
    { storeBytes: 1e300 },
    /learning\.storeBytes must be a safe integer of bytes, got 1e\+300$/,
  );
  rejects({ targets: [] }, /learning\.targets must be an object or null$/);
  rejects({ targets: { allow: ["agents/"], deny: [] } }, /unknown key learning\.targets\.deny /);
  rejects({ targets: { denyNameWords: ["token"] } }, /learning\.targets\.allow is required/);
  rejects({ targets: { allow: [] } }, /learning\.targets\.allow must name at least one path/);
  rejects({ targets: { allow: "agents/" } }, /learning\.targets\.allow must be a list of strings/);
  rejects(
    { targets: { allow: ["agents/"], denySegments: [""] } },
    /learning\.targets\.denySegments rules are 1 to 200 characters, got ""$/,
  );
  rejects(
    { targets: { allow: ["agents/"], denyNamePatterns: ["(unclosed"] } },
    /learning\.targets\.denyNamePatterns holds "\(unclosed", which is no regular expression/,
  );
  rejects(
    { targets: { allow: Array.from({ length: 201 }, (_, index) => `a${index}/`) } },
    /learning\.targets\.allow holds more than 200 rules$/,
  );
});

test("`schedules` — absent is the public definition, a consumer's entries lay over it id by id, an entry's prompt is its own line or `/<id>`, null removes an id, and every malformed value is an error naming the file and the key", async (t) => {
  const absent = await loadHarnessConfig(rootWith(t));
  assert.deepEqual(absent.schedules, HARNESS_CONFIG_DEFAULTS.schedules);
  // The four registered task ids are all `<taskPrefix><id>`.
  for (const taskPrefix of ["mw-", "mw-ee-", "mw-infra-", "mw-site-"]) {
    assert.equal(
      resolveHarnessConfig({ schedules: { taskPrefix } }).schedules.taskPrefix,
      taskPrefix,
    );
  }
  // The base the laying-over cases stand on is defined here: the defaults hold no entry.
  const base = Object.freeze({
    taskPrefix: "mw-",
    entries: Object.freeze({
      "sweep-renovate-prs": Object.freeze({
        prompt: "/sweep-renovate-prs",
        cron: "0 7 * * *",
        staleAfterHours: 72,
        model: "claude-opus-5-6",
        title: "mw-sweep-renovate-prs",
      }),
    }),
  });
  // A prefix alone keeps the base's entries; a field alone keeps the entry's other field.
  assert.deepEqual(schedulesOf({ taskPrefix: "mw-ee-" }, base), {
    taskPrefix: "mw-ee-",
    entries: base.entries,
  });
  assert.deepEqual(
    schedulesOf(
      {
        taskPrefix: "mw-ee-",
        entries: {
          "sweep-renovate-prs": { cron: "20 7 * * *" },
          "sweep-sentry-issues": { cron: "0 9 * * 1" },
        },
      },
      base,
    ),
    {
      taskPrefix: "mw-ee-",
      entries: {
        "sweep-renovate-prs": {
          prompt: "/sweep-renovate-prs",
          cron: "20 7 * * *",
          staleAfterHours: 72,
          model: "claude-opus-5-6",
          title: "mw-sweep-renovate-prs",
        },
        "sweep-sentry-issues": {
          prompt: "/sweep-sentry-issues",
          cron: "0 9 * * 1",
          staleAfterHours: 48,
          model: "claude-opus-5-6",
          title: "mw-ee-sweep-sentry-issues",
        },
      },
    },
  );
  // A consumer's file writes its own entries over the empty defaults.
  const consumer = await loadHarnessConfig(
    rootWith(
      t,
      exporting({
        schedules: {
          taskPrefix: "mw-ee-",
          entries: {
            "sweep-renovate-prs": { cron: "20 7 * * *" },
            "sweep-sentry-issues": { cron: "0 9 * * 1", staleAfterHours: 200 },
          },
        },
      }),
    ),
  );
  assert.deepEqual(consumer.schedules, {
    taskPrefix: "mw-ee-",
    entries: {
      "sweep-renovate-prs": {
        prompt: "/sweep-renovate-prs",
        cron: "20 7 * * *",
        staleAfterHours: 48,
        model: "claude-opus-5-6",
        title: "mw-ee-sweep-renovate-prs",
      },
      "sweep-sentry-issues": {
        prompt: "/sweep-sentry-issues",
        cron: "0 9 * * 1",
        staleAfterHours: 200,
        model: "claude-opus-5-6",
        title: "mw-ee-sweep-sentry-issues",
      },
    },
  });
  // A prompt is the entry's own line: one skill under two ids with different
  // arguments, an id that is no skill's name, and a prompt laid over a base's.
  const lines = schedulesOf(
    {
      entries: {
        "loop-standing": {
          prompt:
            "/loop-issues https://github.com/acme/app/labels/nightly --autonomous --scheduled-run loop-standing",
          cron: "0 9 * * *",
        },
        "loop-label": { prompt: "/loop-issues --max-units 1", cron: "0 21 * * *" },
        "sweep-renovate-prs": { prompt: "/sweep-renovate-prs --quiet" },
      },
    },
    base,
  ).entries;
  assert.deepEqual(lines, {
    "loop-standing": {
      prompt:
        "/loop-issues https://github.com/acme/app/labels/nightly --autonomous --scheduled-run loop-standing",
      cron: "0 9 * * *",
      staleAfterHours: 48,
      model: "claude-opus-5-6",
      title: "mw-loop-standing",
    },
    "loop-label": {
      prompt: "/loop-issues --max-units 1",
      cron: "0 21 * * *",
      staleAfterHours: 48,
      model: "claude-opus-5-6",
      title: "mw-loop-label",
    },
    "sweep-renovate-prs": {
      prompt: "/sweep-renovate-prs --quiet",
      cron: "0 7 * * *",
      staleAfterHours: 72,
      model: "claude-opus-5-6",
      title: "mw-sweep-renovate-prs",
    },
  });
  // A field alone keeps the prompt a base entry spelled.
  assert.equal(
    schedulesOf({ entries: { "loop-label": { cron: "5 5 * * *" } } }, { ...base, entries: lines })
      .entries["loop-label"].prompt,
    "/loop-issues --max-units 1",
  );
  assert.deepEqual(
    schedulesOf({ entries: { "sweep-renovate-prs": { staleAfterHours: 24 } } }, base).entries,
    {
      "sweep-renovate-prs": {
        prompt: "/sweep-renovate-prs",
        cron: "0 7 * * *",
        staleAfterHours: 24,
        model: "claude-opus-5-6",
        title: "mw-sweep-renovate-prs",
      },
    },
  );
  assert.deepEqual(schedulesOf({ entries: { "sweep-renovate-prs": {} } }, base), base);
  // An entry keeps the model it names, also under a field laid over it; one
  // that names none has the default.
  const modelled = schedulesOf(
    { entries: { "loop-standing": { cron: "0 9 * * *", model: "claude-fable-5-2" } } },
    base,
  ).entries;
  assert.deepEqual(modelled["loop-standing"], {
    prompt: "/loop-standing",
    cron: "0 9 * * *",
    staleAfterHours: 48,
    model: "claude-fable-5-2",
    title: "mw-loop-standing",
  });
  assert.equal(modelled["sweep-renovate-prs"].model, "claude-opus-5-6");
  assert.equal(
    schedulesOf(
      { entries: { "loop-standing": { cron: "5 5 * * *" } } },
      { ...base, entries: modelled },
    ).entries["loop-standing"].model,
    "claude-fable-5-2",
  );
  // null removes an id, one the base holds or one it never held.
  assert.deepEqual(
    schedulesOf({ entries: { "sweep-renovate-prs": null, "never-there": null } }, base),
    { taskPrefix: "mw-", entries: {} },
  );
  assert.deepEqual(
    resolveHarnessConfig({ schedules: { entries: { "never-there": null } } }).schedules,
    HARNESS_CONFIG_DEFAULTS.schedules,
  );
  // Laying over never reaches the base it was handed, nor the frozen defaults.
  assert.deepEqual(base.entries, {
    "sweep-renovate-prs": {
      prompt: "/sweep-renovate-prs",
      cron: "0 7 * * *",
      staleAfterHours: 72,
      model: "claude-opus-5-6",
      title: "mw-sweep-renovate-prs",
    },
  });
  assert.deepEqual(HARNESS_CONFIG_DEFAULTS.schedules.entries, {});

  const rejects = (schedules, pattern) =>
    assert.throws(
      () => resolveHarnessConfig({ schedules }),
      (error) => {
        assert.match(error.message, /^harness\.config\.mjs: /);
        assert.match(error.message, pattern);
        return true;
      },
    );
  const switchTo = (entry, entries = modelled) =>
    schedulesOf({ entries: { "loop-standing": entry } }, { ...base, entries }).entries;
  const codex = switchTo({ runtime: "codex" });
  assert.deepEqual(codex["loop-standing"], {
    runtime: "codex",
    prompt: "/loop-standing",
    cron: "0 9 * * *",
    staleAfterHours: 48,
    title: "mw-loop-standing",
  });
  const named = switchTo({ model: "gpt-5" }, codex);
  assert.equal(switchTo({ cron: "0 5 * * *" }, named)["loop-standing"].model, "gpt-5");
  assert.equal(switchTo({ runtime: "claude" }, named)["loop-standing"].model, "claude-opus-5-6");
  assert.throws(
    () => switchTo({ runtime: "codex", model: "claude-opus-5-6" }),
    /loop-standing\.model/,
  );
  assert.throws(() => switchTo({ runtime: "other" }), /loop-standing\.runtime/);
  rejects([], /schedules must be an object$/);
  rejects({ prefix: "mw-" }, /unknown key schedules\.prefix \(known: taskPrefix, entries\)$/);
  rejects({ taskPrefix: "mw" }, /schedules\.taskPrefix must match .* got "mw"$/);
  rejects({ taskPrefix: "Acme-" }, /schedules\.taskPrefix must match/);
  rejects({ taskPrefix: 1 }, /schedules\.taskPrefix must be a non-empty string/);
  rejects({ entries: [] }, /schedules\.entries must be an object of/);
  rejects(
    { entries: { Sweep: { cron: "0 7 * * *" } } },
    /schedules\.entries\.Sweep: an id must match/,
  );
  rejects({ entries: { "sweep-x": "0 7 * * *" } }, /schedules\.entries\.sweep-x must be an object/);
  rejects(
    { entries: { "sweep-x": { cron: "0 7 * * *", skill: "sweep-x" } } },
    /unknown key schedules\.entries\.sweep-x\.skill \(known: prompt, cron, staleAfterHours, model, runtime, title\)$/,
  );
  // A model is an id as the application's menu spells it; which ids exist is the application's to say.
  for (const model of ["Claude Opus", "claude opus", "-x", "claude_opus"]) {
    rejects(
      { entries: { "sweep-x": { cron: "0 7 * * *", model } } },
      /schedules\.entries\.sweep-x\.model must be a model id .* got "/,
    );
  }
  for (const model of [7, null, ""]) {
    rejects(
      { entries: { "sweep-x": { cron: "0 7 * * *", model } } },
      /schedules\.entries\.sweep-x\.model must be a non-empty string/,
    );
  }
  // A prompt is one line that starts a skill: no procedure fits in it.
  for (const prompt of [
    "/sweep-x\nthen open a pull request",
    "sweep-x",
    "Run /sweep-x",
    "/sweep-x  --quiet",
    " /sweep-x",
    "/sweep-x ",
    "/Sweep-x",
    "/",
  ]) {
    rejects(
      { entries: { "sweep-x": { cron: "0 7 * * *", prompt } } },
      /schedules\.entries\.sweep-x\.prompt must be one line — .* got "/,
    );
  }
  for (const prompt of [7, null, ["/sweep-x"], ""]) {
    rejects(
      { entries: { "sweep-x": { cron: "0 7 * * *", prompt } } },
      /schedules\.entries\.sweep-x\.prompt must be a non-empty string/,
    );
  }
  rejects({ entries: { "sweep-x": {} } }, /schedules\.entries\.sweep-x\.cron is required/);
  // An id that names an inherited property is a new id like any other.
  rejects({ entries: { constructor: {} } }, /schedules\.entries\.constructor\.cron is required/);
  assert.deepEqual(
    resolveHarnessConfig({ schedules: { entries: { constructor: { cron: "0 7 * * *" } } } })
      .schedules.entries.constructor,
    {
      prompt: "/constructor",
      cron: "0 7 * * *",
      staleAfterHours: 48,
      model: "claude-opus-5-6",
      title: "mw-constructor",
    },
  );
  rejects(
    { entries: { "sweep-x": { staleAfterHours: 24 } } },
    /schedules\.entries\.sweep-x\.cron is required/,
  );
  for (const cron of ["0 7 * *", "0 7 * * * *", "0  7 * * *", " 0 7 * * *", "daily"]) {
    rejects(
      { entries: { "sweep-x": { cron } } },
      /schedules\.entries\.sweep-x\.cron must be five fields one space apart/,
    );
  }
  rejects({ entries: { "sweep-x": { cron: 7 } } }, /sweep-x\.cron must be a non-empty string/);
  for (const staleAfterHours of [0, -1, 1.5, "48"]) {
    rejects(
      { entries: { "sweep-x": { cron: "0 7 * * *", staleAfterHours } } },
      /schedules\.entries\.sweep-x\.staleAfterHours must be a positive integer/,
    );
  }
});

test("schedule title: an entry's own title is the name the application shows, an entry without one shows `<taskPrefix><id>` with no account number, and a title that is not one short line is an error naming the file and the key", async (t) => {
  const loaded = await loadHarnessConfig(
    rootWith(
      t,
      exporting({
        schedules: {
          taskPrefix: "mw-ee-",
          entries: {
            "file-main-reds": { cron: "0 9 * * *", title: "File failures" },
            "loop-main-reds": { cron: "30 9 * * *" },
          },
        },
      }),
    ),
  );
  assert.equal(loaded.schedules.entries["file-main-reds"].title, "File failures");
  assert.equal(loaded.schedules.entries["loop-main-reds"].title, "mw-ee-loop-main-reds");
  // Eighty characters is the longest, counted as the application shows them.
  const longest = "€😀".repeat(40);
  assert.equal(
    resolveHarnessConfig({
      schedules: { entries: { "sweep-x": { cron: "0 7 * * *", title: longest } } },
    }).schedules.entries["sweep-x"].title,
    longest,
  );
  const rejects = (title, pattern) =>
    assert.throws(
      () =>
        resolveHarnessConfig({
          schedules: { entries: { "sweep-x": { cron: "0 7 * * *", title } } },
        }),
      (error) => {
        assert.match(error.message, /^harness\.config\.mjs: schedules\.entries\.sweep-x\.title /);
        assert.match(error.message, pattern);
        return true;
      },
    );
  for (const title of [
    "Failure\nreport",
    "Failure\treport",
    "Failure report",
    " Failure",
    "Failure ",
    `${"€😀".repeat(40)}€`,
  ]) {
    rejects(title, /must be one line of 1 to 80 characters/);
  }
  for (const title of ["", "  ", 7, null]) rejects(title, /must be a non-empty string/);
});

test("`watch.quietNotice` — absent is an hour and no command, a consumer's values lay over it, and every malformed value is an error naming the file and the key", () => {
  const noticeOf = (quietNotice) => resolveHarnessConfig({ watch: { quietNotice } }).watch;
  assert.deepEqual(resolveHarnessConfig({ watch: {} }).watch, HARNESS_CONFIG_DEFAULTS.watch);
  assert.deepEqual(noticeOf({}), HARNESS_CONFIG_DEFAULTS.watch);
  // Each field alone keeps the other's default; minutes need not be whole.
  assert.deepEqual(noticeOf({ afterMinutes: 0.5 }), {
    quietNotice: { afterMinutes: 0.5, command: null },
  });
  assert.deepEqual(noticeOf({ command: ["notify", "--title", "matchwire"] }), {
    quietNotice: { afterMinutes: 60, command: ["notify", "--title", "matchwire"] },
  });
  assert.deepEqual(noticeOf({ command: null }), HARNESS_CONFIG_DEFAULTS.watch);
  const rejects = (watch, pattern) =>
    assert.throws(
      () => resolveHarnessConfig({ watch }),
      (error) => {
        assert.match(error.message, /^harness\.config\.mjs: /);
        assert.match(error.message, pattern);
        return true;
      },
    );
  for (const afterMinutes of [0, -1, "60", null, Number.NaN, Number.POSITIVE_INFINITY]) {
    rejects(
      { quietNotice: { afterMinutes } },
      /watch\.quietNotice\.afterMinutes must be a number above 0/,
    );
  }
  // A string would need a shell or a split to become a program and arguments.
  for (const command of ["notify-send quiet", [], ["notify", ""], ["notify", 1], {}]) {
    rejects(
      { quietNotice: { command } },
      /watch\.quietNotice\.command must be null or a non-empty list/,
    );
  }
  rejects({ quietNotice: { repeat: true } }, /unknown key watch\.quietNotice\.repeat/);
  rejects({ quiet: {} }, /unknown key watch\.quiet \(known: quietNotice\)/);
  rejects({ quietNotice: [] }, /watch\.quietNotice must be an object/);
  rejects([], /watch must be an object/);
});

test("`filing.bugLabel` — absent or null names no label, a label's name is kept as written, and any other value or key is an error naming the file and the key", async (t) => {
  const rejects = async (filing, pattern) => {
    await assert.rejects(loadHarnessConfig(rootWith(t, exporting({ filing }))), (error) => {
      assert.match(error.message, /^harness\.config\.mjs: /);
      assert.match(error.message, pattern);
      return true;
    });
  };
  for (const none of [{}, { filing: {} }, { filing: { bugLabel: null } }]) {
    assert.deepEqual(
      await loadHarnessConfig(rootWith(t, exporting(none))),
      HARNESS_CONFIG_DEFAULTS,
    );
  }
  for (const bugLabel of ["bug", "kind: bug", "不具合", "b".repeat(50)]) {
    assert.deepEqual(await loadHarnessConfig(rootWith(t, exporting({ filing: { bugLabel } }))), {
      ...HARNESS_CONFIG_DEFAULTS,
      filing: { bugLabel },
    });
  }
  const shape = /filing\.bugLabel must be null or the name of a label: one line of at most 50/;
  for (const wrong of [
    // Longer than GitHub allows, a second line, a list, and a stray space.
    "b".repeat(51),
    "bug\ntodo",
    "bug\n",
    "bug,todo",
    " bug",
    "bug ",
  ]) {
    await rejects({ bugLabel: wrong }, shape);
  }
  await rejects({ bugLabel: "" }, /filing\.bugLabel must be a non-empty string, got ""$/);
  await rejects({ bugLabel: 5 }, /filing\.bugLabel must be a non-empty string, got 5$/);
  await rejects({ bugLabel: false }, /filing\.bugLabel must be a non-empty string, got false$/);
  await rejects({ label: null }, /unknown key filing\.label \(known: bugLabel\)$/);
  await rejects("bug", /filing must be an object$/);
  // The same validator, without a file: a procedure may hand it a value.
  assert.throws(() => resolveHarnessConfig({ filing: { bugLabel: "bug,todo" } }), shape);
});

test("`ledger.pullRequestRepositories` — absent or empty names no repository, a list of `owner/repo` names is kept as written, and any other value or key is an error naming the file and the key", async (t) => {
  const rejects = async (ledger, pattern) => {
    await assert.rejects(loadHarnessConfig(rootWith(t, exporting({ ledger }))), (error) => {
      assert.match(error.message, /^harness\.config\.mjs: /);
      assert.match(error.message, pattern);
      return true;
    });
  };
  for (const none of [{}, { ledger: {} }, { ledger: { pullRequestRepositories: [] } }]) {
    assert.deepEqual(
      await loadHarnessConfig(rootWith(t, exporting(none))),
      HARNESS_CONFIG_DEFAULTS,
    );
  }
  const pullRequestRepositories = ["acme/core", "acme/site.v2", ".a/b.", "_/-"];
  assert.deepEqual(
    await loadHarnessConfig(rootWith(t, exporting({ ledger: { pullRequestRepositories } }))),
    { ...HARNESS_CONFIG_DEFAULTS, ledger: { pullRequestRepositories } },
  );
  const list = /ledger\.pullRequestRepositories must be a list of strings, got /;
  for (const wrong of ["acme/core", null, [5], { 0: "acme/core" }]) {
    await rejects({ pullRequestRepositories: wrong }, list);
  }
  for (const wrong of [
    "acme",
    "acme/core/x",
    "https://github.com/acme/core",
    "../..",
    "acme/..",
    "/core",
    "acme/",
    "acme/co re",
    "",
    // A long run of one character is read in one pass.
    "-".repeat(100_000),
    `-/${"-".repeat(100_000)}!`,
  ]) {
    await rejects(
      { pullRequestRepositories: ["acme/core", wrong] },
      /ledger\.pullRequestRepositories must list "<owner>\/<repo>" names, got "/,
    );
  }
  await rejects(
    { pullRequestRepositories: ["acme/core", "acme/core"] },
    /ledger\.pullRequestRepositories lists "acme\/core" twice$/,
  );
  await rejects(
    { repositories: [] },
    /unknown key ledger\.repositories \(known: pullRequestRepositories\)$/,
  );
  await rejects(["acme/core"], /ledger must be an object$/);
});

test("`mainReds.unfiledWorkflows` — names are kept as written, and a path is refused, because it would match no run and the failure would be filed", async (t) => {
  const load = (unfiledWorkflows) =>
    loadHarnessConfig(rootWith(t, exporting({ mainReds: { unfiledWorkflows } })));
  assert.deepEqual((await load(["deploy.yml"])).mainReds, { unfiledWorkflows: ["deploy.yml"] });
  await assert.rejects(
    load([".github/workflows/deploy.yml"]),
    /mainReds\.unfiledWorkflows must hold names of workflow files/,
  );
});
