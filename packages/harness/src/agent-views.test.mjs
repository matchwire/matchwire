// The AGENTS.md byte-budget gate (ADR-0003) and `mw-sync-agents`, which runs
// it before apm in both modes, and the skill sources' frontmatter under
// `harness/.apm/skills`. The deployed copies are apm's: `pnpm agents:check`
// runs `apm install --frozen` and `apm audit --ci --no-drift` over them
// (ADR-0053). The operating docs' byte budgets live in harness-pins.test.mjs
// (ADR-0212).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  AGENTS_MD_BYTE_BUDGET,
  DOMAIN_CONVENTIONS_DOC,
  PRODUCT_CANON_DOC,
  annotate,
  checkInstructionBudget,
  withoutDeployedHooks,
} from "./agent-views.mjs";
import { schedulesOf } from "./harness-config.mjs";
import { repoRoot } from "./repo-root.mjs";
import { plan } from "./scheduled-runs.mjs";

// The lanes run from the repository root.
const ROOT = repoRoot();
const SYNC_CLI = fileURLToPath(new URL("./sync-agents.mjs", import.meta.url));
const readRepo = (path) => readFileSync(join(ROOT, path), "utf8");

// --- the skill sources --------------------------------------------------------
// Every entry of harness/.apm/skills whose SKILL.md reads is a skill. The
// Claude key controls access through the Skill tool. Codex has its own
// policy, which stays explicit for scheduled filing (ADR-0053).
const SKILLS = "harness/.apm/skills";
const ALL_NAMES = readdirSync(join(ROOT, SKILLS))
  .filter((dir) => {
    try {
      readFileSync(join(ROOT, SKILLS, dir, "SKILL.md"));
      return true;
    } catch {
      return false;
    }
  })
  .sort();
const sourcePolicy = (name) =>
  parseYaml(/^---\n([\s\S]*?)\n---\n/.exec(readRepo(`${SKILLS}/${name}/SKILL.md`))?.[1] ?? "")?.[
    "disable-model-invocation"
  ];
const MODEL_NAMES = ALL_NAMES.filter((name) => sourcePolicy(name) === false);
const EXPLICIT_NAMES = ALL_NAMES.filter((name) => !MODEL_NAMES.includes(name));

// --- frontmatter is YAML, read by the language's own parser (ADR-0190) --------
// apm copies a skill's bytes and judges no YAML, so validity is judged HERE
// with the root `yaml` devDependency. A hint such as `[a | b] [c]` is a flow
// sequence followed by a second node — the parser refuses it, and Claude Code's
// plugin validator reports such a skill as loading with empty metadata — so a
// hint of that shape is a quoted string in the source.

const frontmatterOf = (path) => {
  const block = /^---\n([\s\S]*?)\n---\n/.exec(readRepo(path));
  assert.ok(block, `${path}: no frontmatter block`);
  return parseYaml(block[1]);
};

const isMapping = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

test("every source SKILL.md frontmatter is a YAML mapping with a string name and description", () => {
  const parsed = ALL_NAMES.map((name) => [name, frontmatterOf(`${SKILLS}/${name}/SKILL.md`)]);
  assert.ok(parsed.length > 0, `${SKILLS} is empty — the walk measured nothing`);
  for (const [name, meta] of parsed) {
    assert.ok(isMapping(meta), `${name}: frontmatter is not a mapping`);
    assert.equal(typeof meta.name, "string", name);
    assert.equal(typeof meta.description, "string", name);
  }
});

test("Claude and Codex invocation policies agree except for scheduled filing", () => {
  const scheduled = "file-main-reds";
  assert.ok(MODEL_NAMES.includes(scheduled), "Claude must be able to start file-main-reds");
  assert.ok(EXPLICIT_NAMES.length > 0, "no explicit skill — the policy is untested");
  const implicit = MODEL_NAMES.filter((name) => name !== scheduled);
  assert.ok(implicit.length > 0, "no implicit skill — the opt-in is untested");
  for (const name of EXPLICIT_NAMES) {
    assert.equal(
      frontmatterOf(`${SKILLS}/${name}/SKILL.md`)["disable-model-invocation"],
      true,
      name,
    );
  }
  for (const name of [...EXPLICIT_NAMES, scheduled]) {
    const policy = parseYaml(readRepo(`${SKILLS}/${name}/agents/openai.yaml`));
    assert.equal(policy?.policy?.allow_implicit_invocation, false, name);
  }
  for (const name of implicit) {
    assert.throws(
      () => readRepo(`${SKILLS}/${name}/agents/openai.yaml`),
      /ENOENT/,
      `${name} is a model-invocable skill and must not carry the explicit-only policy`,
    );
  }
});

test("DeepWiki is gone from the dev-support MCP config and agent instructions", () => {
  assert.doesNotMatch(readRepo(".mcp.json"), /deepwiki/i);
  assert.doesNotMatch(readRepo("AGENTS.md"), /deepwiki/i);
});

// --- the AGENTS.md instruction budget gate (ADR-0003) -----------------------

// A minimal AGENTS.md-shaped body that satisfies the pointer requirement,
// padded with ASCII to an exact byte size. The head is deliberately MULTIBYTE:
// the budget is a byte count, and an ASCII-only fixture cannot tell one from a
// character count, and a gate that counted characters would let a multibyte
// AGENTS.md past Codex's truncation limit while every boundary below stayed
// green.
const withPointer = (targetBytes) => {
  const base = `# AGENTS.md\n\nSee ${DOMAIN_CONVENTIONS_DOC} and ${PRODUCT_CANON_DOC}.\n\n${"€".repeat(60)}\n`;
  return base + "x".repeat(targetBytes - Buffer.byteLength(base, "utf8"));
};

test("budget boundary: one byte under passes, at the budget fails naming size, budget, remedy", () => {
  assert.deepEqual(checkInstructionBudget(withPointer(AGENTS_MD_BYTE_BUDGET - 1)).errors, []);
  const atBudget = withPointer(AGENTS_MD_BYTE_BUDGET);
  // The fixture must exercise the distinction it exists for: at the budget its
  // character count falls short of its byte count.
  assert.notEqual(atBudget.length, AGENTS_MD_BYTE_BUDGET);
  const { errors } = checkInstructionBudget(atBudget);
  assert.equal(errors.length, 1);
  assert.match(errors[0], new RegExp(`is ${AGENTS_MD_BYTE_BUDGET} bytes`)); // the actual size
  assert.match(errors[0], new RegExp(`${AGENTS_MD_BYTE_BUDGET}-byte budget`)); // the budget
  assert.match(errors[0], /Move a domain bullet .* docs\/domain-conventions\.md/);
  assert.match(errors[0], /never raise project_doc_max_bytes/);
});

// The domain move is used up, so a message that named only it would ask for
// nothing that could be done; and a message that sent a rule into an ADR would
// name the move that left rules where no reader looks.
test("the red line names the domain move and the order of rule homes, and says that a rule never moves into an ADR", () => {
  const { errors } = checkInstructionBudget(withPointer(AGENTS_MD_BYTE_BUDGET));
  assert.equal(errors.length, 1, `expected exactly one entry, got ${JSON.stringify(errors)}`);
  const [red] = errors;
  assert.match(red, new RegExp(`domain bullet from §Conventions into ${DOMAIN_CONVENTIONS_DOC}`));
  assert.match(
    red,
    /make it a check whose error message names the fix; .* into that surface's rule file, which AGENTS\.md points to by reference; keep in AGENTS\.md only a rule that binds every unit/,
  );
  assert.match(red, /never the rule itself: an ADR is not a place to move a rule to/);
});

test("a missing canonical-subdoc reference is a hard error, one per subdoc", () => {
  const { errors } = checkInstructionBudget("# AGENTS.md\n\nno pointer here\n");
  assert.equal(errors.length, 2);
  assert.match(errors[0], /does not reference docs\/domain-conventions\.md/);
  assert.match(errors[1], /does not reference docs\/product-canon\.md/);
  const onlyDomain = checkInstructionBudget(
    "# AGENTS.md\n\nsee docs/domain-conventions.md\n",
  ).errors;
  assert.equal(onlyDomain.length, 1);
  assert.match(onlyDomain[0], /does not reference docs\/product-canon\.md/);
});

test(".codex/config.toml never raises project_doc_max_bytes", () => {
  assert.doesNotMatch(readRepo(".codex/config.toml"), /project_doc_max_bytes/);
});

test("the report line states current bytes, the budget and the headroom, red or green", () => {
  for (const bytes of [1_000, AGENTS_MD_BYTE_BUDGET - 1, AGENTS_MD_BYTE_BUDGET + 50]) {
    const { report } = checkInstructionBudget(withPointer(bytes));
    assert.match(report, /^AGENTS\.md /);
    assert.ok(report.includes("24,576 B"), report);
    assert.ok(
      report.includes(`(${AGENTS_MD_BYTE_BUDGET - bytes} B left`.replace(/(\d)(\d{3}) /, "$1,$2 ")),
      report,
    );
  }
});

// The workflow-command prefix is what makes GitHub render a line as an
// annotation, and it must appear ONLY in CI.
test("the CI annotation prefix is added only under GITHUB_ACTIONS", () => {
  assert.equal(annotate("warning", "m", true), "::warning::m");
  assert.equal(annotate("error", "m", true), "::error::m");
  assert.equal(annotate("warning", "m", false), "m");
  assert.equal(annotate("error", "m", undefined), "m");
});

// --- the caller's wiring, end to end -----------------------------------------

// The script reads the repository through repoRoot() — the cwd, or
// MW_REPO_ROOT — so a fixture run is the REAL script spawned with the fixture
// as its cwd. Getting this wrong makes every fixture assertion
// silently measure the real repository instead.
const runSync = (args, { root = ROOT, ...options } = {}) =>
  spawnSync(process.execPath, [SYNC_CLI, ...args], { cwd: root, encoding: "utf8", ...options });

test("an unknown flag, the retired --sections included, is a usage error", () => {
  for (const flag of ["--nope", "--sections"]) {
    const run = runSync([flag]);
    assert.equal(run.status, 2, flag);
    assert.match(run.stderr, /^usage: mw-sync-agents \[--check\]$/m, flag);
  }
});

// The fixture is an apm.yml and a lock whose `apm_version` no apm-cli release
// carries, so neither an `apm` on PATH nor `uvx --offline` can run it: the
// apm half is skipped outside CI by the command's own rule, and these runs
// measure the budget alone. No install and no network.
const FIXTURE_LOCK = "lockfile_version: '4'\napm_version: 0.0.0\ndependencies: []\n";
const writeApmSurface = (dir) => {
  writeFileSync(join(dir, "apm.yml"), "name: fixture\nversion: 0.0.0\n");
  writeFileSync(join(dir, "apm.lock.yaml"), FIXTURE_LOCK);
};

/**
 * A hermetic git repository carrying the surface `sync-agents.mjs` reads, so
 * `git status` can say whether a run wrote anything. Same shape
 * sync-main-checkout.test.mjs uses: this machine's global config (hooksPath, a
 * signing key, init.defaultBranch) must not reach the fixture. A global
 * pre-commit hook that REWRITES files is the nastiest of these — it turns the
 * byte assertions below red while pointing at nothing.
 *
 * `GITHUB_ACTIONS` must be stripped from the INHERITED environment, not merely
 * left unset: this suite runs inside GitHub Actions too, where the ambient
 * `GITHUB_ACTIONS=true` would leak in and a "no prefix outside CI" assertion
 * would be measuring a CI tree while claiming otherwise.
 */
const budgetFixture = (t, prefix) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeApmSurface(dir);
  const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
  const git = (...args) => {
    const run = spawnSync("git", args, { cwd: dir, encoding: "utf8", env: gitEnv });
    assert.equal(run.status, 0, `git ${args.join(" ")}: ${run.stderr}`);
    return run.stdout;
  };
  const commit = (bytes, message) => {
    writeFileSync(join(dir, "AGENTS.md"), withPointer(bytes));
    git("add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", message);
  };
  const { GITHUB_ACTIONS: _ambient, ...cleanEnv } = process.env;
  const check = (env = {}) => runSync(["--check"], { root: dir, env: { ...cleanEnv, ...env } });
  git("init", "-q", "-b", "main", ".");
  return { check, cleanEnv, commit, dir, git };
};

test("both modes print the report line of the fixture's AGENTS.md, and --check writes nothing", (t) => {
  const { check, cleanEnv, commit, dir, git } = budgetFixture(t, "budget-report-");
  const bytes = AGENTS_MD_BYTE_BUDGET - 300;
  commit(bytes, "root");
  // Reading the FIXTURE's AGENTS.md and not the repository's — the two differ
  // by construction, which is what makes every assertion below about the
  // fixture.
  assert.notEqual(
    Buffer.byteLength(readRepo("AGENTS.md"), "utf8"),
    bytes,
    "the fixture size must differ from the real file, or this test proves nothing",
  );

  const checked = check();
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /^AGENTS\.md 24,276 B \/ 24,576 B \(300 B left, 98\.8%\)$/m);
  assert.equal(git("status", "--porcelain"), "", "--check must write nothing");

  // The default run reports the budget first, then stops naming the apm-cli
  // version it needs, because nothing here can run that version.
  const synced = runSync([], { root: dir, env: cleanEnv });
  assert.equal(synced.status, 1, synced.stderr);
  assert.match(synced.stdout, /^AGENTS\.md 24,276 B \/ 24,576 B/m);
  assert.match(
    synced.stderr,
    /apm-cli 0\.0\.0 \(the version apm\.lock\.yaml records\) is not on this machine/,
  );
  assert.match(synced.stderr, /pip install --user apm-cli==0\.0\.0/);
});

test("--check outside CI with no apm to run skips the apm half on one line and exits 0; in CI it is red", (t) => {
  const { check, commit } = budgetFixture(t, "budget-no-apm-");
  commit(AGENTS_MD_BYTE_BUDGET - 1224, "root");
  const local = check();
  assert.equal(local.status, 0, local.stderr);
  assert.match(
    local.stdout,
    /^mw-sync-agents --check: skipped the apm half \(apm-cli 0\.0\.0 is not on this machine; CI runs it\)\.$/m,
  );
  const inCi = check({ GITHUB_ACTIONS: "true" });
  assert.equal(inCi.status, 1);
  assert.match(inCi.stderr, /^::error::mw-sync-agents --check: apm-cli 0\.0\.0 /m);
});

// --- a consumer's budget and pointers (harness.config.mjs, ADR-0250) ------

const writeConfig = (dir, config) =>
  writeFileSync(
    join(dir, "harness.config.mjs"),
    `export default ${JSON.stringify(config, null, 2)};\n`,
  );

test("only the configured Claude task can load scheduled filing through Skill", (t) => {
  const root = mkdtempSync(join(tmpdir(), "scheduled-filing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const guard = join(ROOT, "harness/.apm/hooks/scripts/guard-file-main-reds.mts");
  const skill = "file-main-reds";
  const args = "https://github.com/example/app/labels/main-red";
  const prompt = `/${skill} ${args}`;
  const transcript = join(root, "session.jsonl");
  const content = `<scheduled-task name="demo-${skill}" file="/fixture/SKILL.md">\nScheduled run.\n\n${prompt}\n</scheduled-task>`;
  const turn = {
    type: "user",
    sessionId: "session",
    promptId: "turn",
    promptSource: "system",
    rowSource: "desktop-task",
    origin: { subkind: "scheduled-trigger" },
    message: { role: "user", content },
  };
  const input = {
    tool_name: "Skill",
    tool_input: { skill, args },
    cwd: root,
    session_id: turn.sessionId,
    prompt_id: turn.promptId,
    transcript_path: transcript,
  };
  const check = (decision, payload = input) => {
    const run = spawnSync(process.execPath, [guard], {
      env: { ...process.env, CLAUDE_PROJECT_DIR: root },
      encoding: "utf8",
      input: JSON.stringify(payload),
      timeout: 150_000,
    });
    assert.equal(run.status, 0, run.stderr);
    const verdict = run.stdout ? JSON.parse(run.stdout).hookSpecificOutput : undefined;
    assert.equal(verdict?.permissionDecision, decision);
    if (decision) assert.equal(verdict.hookEventName, "PreToolUse");
  };
  const writeTurn = (row) => writeFileSync(transcript, `{}\n${JSON.stringify(row)}\n`);
  const configure = (entry, others = {}) => {
    const schedules = schedulesOf({
      taskPrefix: "demo-",
      entries: { [skill]: { cron: "0 9 * * *", ...entry }, ...others },
    });
    writeConfig(root, { schedules });
    return schedules;
  };

  check(undefined, { ...input, tool_input: { skill: "review" } });
  writeTurn(turn);
  check("deny"); // No schedule in this checkout.
  configure({ prompt, runtime: "codex" });
  check("deny");
  const schedules = configure({ prompt });
  check(undefined);
  // The next account must be able to start the task under the name we propose.
  const base = schedules.taskPrefix + skill;
  const { steps } = plan({
    schedules,
    stores: [{ label: "made-up/account", open: true, tasks: [] }],
    folders: [base],
    mainCheckout: root,
    sessionFolder: root,
  });
  const proposed = steps[0].arguments.taskId;
  assert.notEqual(proposed, base);
  writeTurn({ ...turn, message: { role: "user", content: content.replace(base, proposed) } });
  check(undefined);
  configure({ prompt }, { [`${skill}-2`]: { cron: "0 10 * * *" } });
  check("deny");
  configure({ prompt });
  writeTurn(turn);
  check("deny", { ...input, prompt_id: "later" });
  check("deny", { ...input, agent_id: "child" });
  check("deny", { ...input, session_id: "other" });
  check(undefined, { ...input, cwd: mkdtempSync(join(root, "worktree-")) });
  for (const value of [undefined, `"${args}"`, `${args} extra`, `${args}-other`]) {
    check("deny", { ...input, tool_input: { skill, args: value } });
  }
  // The text alone still matches when Claude lacks evidence of its origin.
  for (const change of [{ promptSource: "user" }, { rowSource: "user" }, { origin: undefined }]) {
    writeTurn({ ...turn, ...change });
    check("deny");
  }
  for (const text of [content.replace("demo-", "other-"), content.replace(args, `${args}-other`)]) {
    writeTurn({ ...turn, message: { role: "user", content: text } });
    check("deny");
  }
  // A milestone or a Project can be the target too. Every prompt below is the
  // configured one, so only the form of its URL decides.
  for (const [path, decision] of [
    ["example/app/milestone/3", undefined],
    ["example/app/milestone/03", "deny"],
    ["example/app/milestone/3?closed=1", "deny"],
    ["example/app/milestones/3", "deny"],
    ["example/app/issues/3", "deny"],
    ["orgs/example/projects/3", undefined],
    ["users/example/projects/3", undefined],
    ["orgs/example/projects/3/views/1", "deny"],
    ["teams/example/projects/3", "deny"],
  ]) {
    const target = `https://github.com/${path}`;
    const line = `/${skill} ${target}`;
    configure({ prompt: line });
    writeTurn({ ...turn, message: { role: "user", content: content.replace(prompt, line) } });
    check(decision, { ...input, tool_input: { skill, args: target } });
  }
  rmSync(transcript);
  check("deny");
});

test("an empty pointer list passes a pointerless AGENTS.md, and a smaller budget is the red line", (t) => {
  const pointerless = budgetFixture(t, "budget-pointers-");
  writeFileSync(join(pointerless.dir, "AGENTS.md"), "# AGENTS.md\n\nno pointer bullet here\n");
  writeConfig(pointerless.dir, { agentViews: { agentsMdPointers: [] } });
  const green = pointerless.check();
  assert.equal(green.status, 0, green.stderr);
  assert.match(green.stdout, /^AGENTS\.md \d+ B \/ 24,576 B/m);
  writeConfig(pointerless.dir, { agentViews: { agentsMdPointers: ["docs/mine.md"] } });
  const missing = pointerless.check();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /AGENTS\.md does not reference docs\/mine\.md/);

  const small = budgetFixture(t, "budget-small-");
  writeFileSync(join(small.dir, "AGENTS.md"), readRepo("AGENTS.md"));
  writeConfig(small.dir, { agentViews: { agentsMdByteBudget: 1024, agentsMdPointers: [] } });
  const red = small.check();
  assert.equal(red.status, 1);
  assert.match(red.stdout, /^AGENTS\.md [\d,]+ B \/ 1,024 B/m);
  assert.match(red.stderr, /at or over the 1024-byte budget/);
  assert.match(red.stderr, /below that\)\. Move a rule by the order of rule homes \(ADR-0003\)/);
  assert.doesNotMatch(red.stderr, /Move a domain bullet/);
});

test("withoutDeployedHooks takes out the package's hooks, a hand-edited one included, and keeps the repository's own", () => {
  // A local timeout change could leave two copies of the same hook running.
  const deployed = [
    ".claude/hooks/harness/scripts/stop-gate.mjs",
    ".claude/hooks/harness/scripts/ensure-deps.mjs",
  ];
  const gate = 'node "${CLAUDE_PROJECT_DIR}/.claude/hooks/harness/scripts/stop-gate.mjs"';
  const settings = {
    $schema: "https://json.schemastore.org/claude-code-settings.json",
    permissions: { allow: ["Bash(ls)"] },
    hooks: {
      Stop: [
        { hooks: [{ type: "command", command: gate, timeout: 601 }] },
        { hooks: [{ type: "command", command: `${gate}; true` }] },
        { hooks: [{ type: "command", command: "echo own" }] },
      ],
      SessionStart: [
        {
          matcher: "*",
          hooks: [
            {
              type: "command",
              command: 'node "${CLAUDE_PROJECT_DIR}/.claude/hooks/harness/scripts/ensure-deps.mjs"',
            },
            { type: "command", command: "echo mixed" },
            {
              type: "command",
              command: "node .claude/hooks/harness/scripts/stop-gate.mjs.local",
            },
          ],
        },
      ],
    },
  };
  const before = JSON.stringify(settings);
  assert.deepEqual(withoutDeployedHooks(settings, deployed), {
    $schema: settings.$schema,
    permissions: { allow: ["Bash(ls)"] },
    hooks: {
      Stop: [{ hooks: [{ type: "command", command: "echo own" }] }],
      // A group that mixed the package's hook with the repository's keeps the
      // repository's, and a path that only begins with a deployed one stays.
      SessionStart: [
        {
          matcher: "*",
          hooks: [
            { type: "command", command: "echo mixed" },
            {
              type: "command",
              command: "node .claude/hooks/harness/scripts/stop-gate.mjs.local",
            },
          ],
        },
      ],
    },
  });
  assert.equal(JSON.stringify(settings), before, "the input is not changed");
  // Only the package's hooks: nothing is left, so the merged file goes.
  const codex = { hooks: { Stop: [{ hooks: [{ type: "command", command: gate }] }] } };
  assert.equal(withoutDeployedHooks(codex, deployed), undefined);
  // The schema key alone stays, as this repository's settings.json does.
  assert.deepEqual(withoutDeployedHooks({ $schema: "s", ...codex }, deployed), { $schema: "s" });
});
