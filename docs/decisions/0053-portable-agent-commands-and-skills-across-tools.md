# 0053 — Portable agent commands and skills across tools

Status: Accepted (2026-06-28), amended 2026-09-01 — one source tree: `agents/commands/` folded into `agents/skills/` with invocation policy as one fail-closed frontmatter bit (`invocation: model` opts in; absent = explicit-only), and the Gemini CLI view retired; amended 2026-12-13 — this repository's sources are plain `SKILL.md` files that both views copy, and the template grammar and the `invocation:` bit are retired, a consumer's own skills being plain too; amended 2026-12-13 — the source moved to one apm package at `harness/`, and `apm install` writes the views and the hooks in place of the generator; amended 2026-12-31 — scheduled filing names one GitHub label URL, and the rules for tracker writes are worded for GitHub Issues

## Context

ADR-0003 makes repository instructions portable through `AGENTS.md`, with thin
tool bridges where required. Reusable procedures have a harder portability
problem: Claude Code, Codex, and Gemini CLI consume different directories,
frontmatter, invocation prefixes, hook systems, and runtime modes. Maintaining
tool-specific copies by hand would split the source of truth, while treating one
tool's directory as canonical would leak that tool's semantics into every other
view.

The formats do share enough structure for deterministic projection. Agent Skills
use `SKILL.md`; Claude Code has command and skill directories; Codex consumes
project skills from `.agents/skills`; Gemini CLI consumes TOML commands. The
repository already uses the same source→generated-view pattern for `llms.txt`
(ADR-0042).

## Decision

Author every reusable procedure once under the neutral, visible source, the
apm package at `harness/`, and deploy the committed tool views with
`apm install`, which `packages/harness/src/sync-agents.mjs` runs
(`pnpm agents:sync` / `just sync`):

- `harness/.apm/skills/<name>/SKILL.md` contains every procedure — one tree, one
  shape. This repository's sources are **plain**. Both views receive the same
  files byte for byte, including Claude's `argument-hint:` and
  `disable-model-invocation` keys. Failing the Agent Skills reference
  validator, whose field allowlist rejects both keys, is the price of one
  copy for every tool. Codex ignores those keys and reads its own invocation
  policy from `agents/openai.yaml`, which apm deploys beside the skill
  .
- Deployed consumers are `.claude/skills` (Claude Code) and `.agents/skills`
  (the Agent Skills standard surface: Codex, Cursor, and any other consumer —
  invocation policy rides the per-skill `agents/openai.yaml` where a consumer
  honors one, and the source's declaration stays the single authority a
  future consumer's own enforcement derives from). The
  `.claude/commands` view retired when Claude Code merged commands into
  skills (`/name` invokes either identically), and the `.gemini/commands`
  TOML view retired unused.

`harness/` is the only hand-edited procedure tree. `.agents/` is Codex's
hidden deployed view, not another source, and no deployed file carries a banner:
apm copies the files as they are. A consumer repository pins a release tag
of this repository. If the release predates the switch to a single apm
package, the consumer still runs that release's generator on its own
`agents/` until it upgrades to the package (ADR-0250). Any file under a
deployed directory that
`apm.lock.yaml` does not list is drift by name; a file git would not ship (an
ignored `.DS_Store`) is not counted.

### No template grammar

Every skill is a plain `SKILL.md`, a consumer's override under its own
`.apm/skills/` included (ADR-0250). A difference between tools is written in
the body in tool-neutral words, and placing one copy in several tools
is the job of the apm package's `targets` (ADR-0250). There are no per-tool
branches and no invocation token; Alternatives says why.

`AGENTS.md`, the docs and every skill are read directly by every runtime, so
they name procedures **without an invocation prefix**, such as `review`
(ported back from the infra repo's ADR-0010): presenting `/name` as the
shared name shows Codex — which invokes `$name` — the wrong syntax, and one copy
serves every tool only when it names procedures the same way.
No test reads that spelling: a reader of a prefixed name still finds the
procedure by its name, so the writer and review keep the rule. Generic
placeholders like `/name` and URL routes are not procedure names, so the rule
does not reach them. `LOOP.md` is
exempt: it is a runtime contract whose reference adapter is Claude Code
desktop, and `specs/` are historical records.

### Invocation policy

Explicit commands pair Claude's `disable-model-invocation: true` with
Codex's `policy.allow_implicit_invocation: false`. Skills that both tools
can start implicitly set the Claude key to `false` and omit the Codex policy.

Scheduled filing needs a different pairing. Claude received the registered
prompt inside a scheduled task and called its Skill tool. The explicit-only
setting blocked the call before `file-main-reds` could record its start.
Changing the prompt would require a maintainer to register the
task again and would still leave the tool blocked. The Claude key is therefore
`false` for this skill. Codex retains its explicit-only policy because
allowing implicit invocation there would do nothing for the Claude schedule.

A model might mistake issue text for a request to file somewhere else.
Instructions alone cannot prevent that. Claude's `PreToolUse` hook for
`Skill` checks this call before loading the procedure. The checkout's
definition supplies the runtime and full prompt. The hook and skill
resolve the task name with the same function that proposes names at
registration. Checking only the base name refused a scheduled turn from
a second Claude account. Stripping every numeric suffix could instead
admit a task that belongs to a different definition (ADR-0271). The tool
argument must be the same single GitHub label, milestone or Project URL. A direct
slash command takes a separate path and can still name another one.

In Claude Code 2.1.345, the hook supplied the session and prompt IDs.
The desktop scheduler's first user row identified the scheduled trigger
and contained both IDs and the task envelope. The row ended within the
first 8 KiB in the failed session. Reading at most 64 KiB leaves room for
a larger preamble while limiting access to the start of this session.
Missing or changed evidence stops filing. This check relies on the local
runtime and its records. It does not grant tracker permissions or mediate
other tools.

### Deterministic committed deployment

`apm install` deploys every view from `harness/` and records each deployed
file's hash in `apm.lock.yaml`, at the apm-cli version the lock records.
Before that install, `sync-agents.mjs` deletes the files that the lock lists
and removes the lock's rows for the repository's own files
(`local_deployed_files` and their hashes). apm cleans up a root file that has no
source any more without asking whether a package now deploys to the same path,
so a row left behind after an override was deleted gave the package's file a
wrong hash in one run and deleted it in the next, both with exit 0. Until the
install has ended, the sync keeps the whole lock in the worktree's git
directory, so the next sync can undo one that was killed half way. The sync
ends with `apm audit --ci --no-drift`, so its exit 0 means that the deployed
files match the lock.

The audit cannot see a skill that the lock has lost. With its rows removed, a
skill from the repository's own `.apm/skills/` is a stranger to apm: when its
folder holds a file that differs from the source, apm skips the skill, exits 0
and writes a lock without it. So the sync reads those folders before it removes
anything, except one that a package's rows name, which apm still takes for its
own. It removes and names what is certainly nobody's work: a `.DS_Store`, a
license that apm carried there for a package, and a copy of the skill's own
source, which a killed run leaves. In these cases it exits 1 and removes
nothing:

- Anything else in such a folder is not listed in the lock, is a link or cannot
  be read, because it can be somebody's work.
- A folder above a file that the sync would remove or rewrite is a link,
  because the file behind it can lie outside the repository.
- The source of an own skill is a link, or two sources share the name that apm
  rewrites them to, because apm then leaves a skill out and reports no error.

After the audit, the sync fails if the new lock does not list each own skill's
`SKILL.md` among the repository's own files.

`sync-agents.mjs --check` runs `apm install --frozen`, a stray-file walk over
the lock, the same look for own skills that the lock lacks or that share a name,
and `apm audit --ci --no-drift`; `pnpm agents:check`, `pnpm check`,
and the same step in `ci.yml`'s `check-rest` lane fail on drift. The walk
counts as deployed what the lock lists apm as deploying, from a package and
from the repository's own `.apm/` (a consumer's overrides and its own skills),
and every other file under the skill and hook places is a stray. A consumer
repository may also hold skills installed by the skills CLI, which records
them in `skills-lock.json` and pins their content itself; that is not apm's
deployment to judge, so the walk leaves the places `skills-lock.json` names
out. The audit skips its drift replay because the replay's guard watches every
file under the deploy roots, nested worktrees and concurrent checks' rewrites
included, apm offers no setting to narrow it, and the frozen install, the
before/after comparison, the stray-file walk and the content-integrity check
stayed red on all thirteen broken deployments in the audit.
Outside CI, a machine without that apm-cli skips the apm half with one line; in
CI it is red.
Deployed views stay committed so a fresh clone and a contributor who never runs
apm still receive working procedures.

The same package holds the narrowly supported runtime integration:

- `harness/.apm/hooks/hooks.json` is the authored hook declaration. apm writes
  it into `.claude/settings.json` and `.codex/hooks.json`, with the scripts it
  names copied under each tool's `hooks/harness/`. Codex runs its hook commands
  relative to the session cwd, so Codex is started at the repository root.
- `.codex/config.toml` is hand-written: it turns Codex hooks on and lists the
  one compatible dev-support MCP server, Context7, the same server `.mcp.json`
  lists.
- Runtime modes never cross tools. A procedure that needs a Claude-only mode
  branches it and states an equivalent deliverable/write-scope constraint for
  other runtimes.
- One post-write entry point runs the formatter. It resolves edited paths from
  each runtime's payload, reports failures to the model, and never masks them
  with `|| true`. Nothing re-deploys on write; the stop gate's `agents:check`
  catches a source edited without `pnpm agents:sync`.
- Session-start and post-write/stop backstops call the `ensure-deps` hook.
  Dependency readiness is proven by a marker written only after a successful
  frozen install. The marker holds the lockfile digest and the path of the
  checkout that was installed. A partial `node_modules` directory is not
  sufficient, and neither is one that was copied from another checkout: the
  Claude Code desktop app copies the root directory, marker included, into the
  worktrees it makes, without the `node_modules` of the workspace packages.
- The stop gate checks the tree the session works in: the hook payload's cwd
  when it lies in the same repository, because the Claude Code desktop app
  points `CLAUDE_PROJECT_DIR` at the original checkout even in a worktree
  session. It runs only when that tree holds a change to a tracked file or a
  commit that no remote reaches, and uses a runtime-neutral consecutive-block
  cap.

`LOOP.md` holds the runtime-neutral loop contract. The `agent-runtime` skill
holds the rules for continuation, waits, child-agent communication, connection readiness,
tracker write recovery and asks to the maintainer (ADR-0079),
written once in tool-neutral words for every runtime. Skills
that delegate or watch refer to it rather than copy an adapter. Claude Code
desktop remains the reference adapter, not the source format.

The adapter states observable obligations and lets the maintainer's capable
model choose among the runtime's available tools. Children inherit that model;
the harness does not select cheaper delegates or pin provider model ids.
API names belong in the instructions only where they distinguish contracts,
such as a goal versus a process wait. A configured MCP entry is insufficient
evidence of a callable connection; a failed read is an unavailable dependency,
never an empty issue query. Discovery and current-client diagnostics distinguish
an undiscovered tool from authentication, permission and network/service failures;
an unknown cause stays unknown. A supported recovery follows that evidence within
existing authorization, preserving consent and unrelated client state. Permission
denial does not authorize broader scopes or another identity, and network failure
does not imply a login problem. A successful read requires no recovery.

A same-task native read after recovery proves access; a login message or ready
notification alone cannot. Restored access resumes the retained operation through
the tracker protocol below, including reconciliation of unknown writes. Unfinished
consent or unavailable recovery remains pending with its cause, attempt and next
action; independent work may continue. Missing tools alone do not select browser
work. This fills a recovery step in the existing adapter without a new diagnostic
engine, credential store or client-specific login recipe. The observed repair and
independent failing/passing scenario review establish the procedure's basis, not
reduced recurrence; that requires a comparable later application.

The former unit synchrony sentence pins are retired under ADR-0220: the
deployed-view drift check covers deployment, and an
independent scenario review covers the runtime contract. Relocating an adapter
must not require duplicating its old prose to satisfy a test.

### Tracker writes end with reconciliation

The shared runtime contract covers unit reports and filings, loop claims and
completion, seed/group operations and quality intake. A body or a comment can
change more than its own text: GitHub adds a cross-reference to each issue
that the text names. So a read before the report cannot certify the state
after it. Use `gh` to read and write, retain the operation's intent and
returned identities, apply serial explicit patches, then read back after the
last write, including a subsequent report or repair. Continuation context
carries unresolved operations; it is not another issue database or a permanent
reconciliation service.

Readback has observable limits. An earlier version kept issues in Linear. On
2026-09-05 one read there returned an issue that blocked 44 others. Two more
issues each named that issue as their blocker, and neither was among the 44,
even on a repeat read. The answer did not say that it was incomplete, who had
added a relation, or when. So neither a short list nor a repeated identical
answer proves that a read is complete. On GitHub, read every page of a list,
and read the opposite issue when a required relation is missing.

Reconcile changed fields and required known endpoints, not an alleged complete
graph. Recover only individually attributable effects within an owned operation
scope; a shared issue's before/after difference, timing or build claim cannot
attribute a new edge. Preserve unowned changes and keep the affected operation
pending with its next read or remaining patch. Re-reading updatedAt does not
implement compare-and-swap, and this protocol cannot prevent a remote writer
from changing the issue between reads. An unresolved affected issue cannot be
selected or called complete; independent ready work can continue.

Unknown create/comment responses require rediscovery by retained identity and
all available comment pages before a retry. Reuse confirmed IDs and apply only
remaining mutations; if rediscovery is unavailable, retain pending rather than
manufacture a duplicate. The owner escalates only a real intent decision. This
uses existing native capabilities and serial orchestration without another SDK,
executor, state store or standing human gate. Isolated native trials and an
independent scenario review validate the procedure; a prose equality test would
not exercise these remote effects (ADR-0220).

## Alternatives considered

- **Keep `.claude/` canonical and generate other tools** — preserves one tool's
  directory as the source and makes neutral consumers depend on Claude-specific
  structure. A source distinct from every consumer removes that ambiguity.
- **Hand-maintain per-tool copies** — drifts on the first non-atomic edit and
  makes review unable to identify the authoritative version.
- **Gitignore generated views** — fresh clones and contributors who do not run
  `apm install` receive no procedures.
- **Symlink tool directories** — cannot bridge Claude's command/skill split,
  Gemini TOML, Codex policy sidecars, or platform-specific frontmatter.
- **A template grammar** — the old generator used inline `{{for:<tool>}}`
  branches and expanded `{{cmd:name}}` to each tool's prefix. This kept
  tool-specific text out of the generator and avoided implicitly rewriting
  bare `/name` text. The two generated copies of the public skills differed
  by 117 lines. Plain sources removed that difference. A package manager
  copies a `SKILL.md` verbatim, so it cannot expand those templates. apm
  places one plain copy in both tools (ADR-0250).
- **Slash-prefixed procedure names throughout shared docs** — the original
  notation ("procedures are written `/name`, Codex readers translate to
  `$name`") kept `AGENTS.md` correct for Claude/Gemini but presented Codex
  with another runtime's syntax and leaned on a legend to undo it. Neutral
  names keep the directly consumed instruction layer genuinely
  runtime-independent.
- **Run format and sync as separate post-write hooks** — runtimes may execute
  them concurrently, allowing sync to read an unformatted source. One serialized
  entry point fixes the ordering structurally.

## Consequences

- Claude Code and Codex receive the same procedures from one reviewable
  source.
- Contributors edit `harness/` (and `.codex/config.toml` / `.mcp.json` where
  applicable), then run `pnpm agents:sync`; deployed procedure and hook files
  are never hand-maintained.
- Adding a tool is adding a target apm supports to the package's `targets`;
  no procedure content is duplicated.
- Hooks improve feedback and local freshness; committed views plus the drift
  gate remain the correctness boundary.
- Dependency bootstrap applies equally to explicit worktrees and app-created
  session worktrees, so local guards do not silently fail open after a lockfile
  change.
