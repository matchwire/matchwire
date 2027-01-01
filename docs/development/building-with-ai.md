# How we build matchwire with AI

A maintainer wanted an agent to be able to answer “When can I remove a test?”
The change that answered it made the instructions shorter. You can
[follow that pull request](#follow-one-change) or
[choose a skill for your task](#choose-a-skill). The example comes from the
project’s private history. You can follow the decisions below without
access to the original pull request.

## Follow one change

### What did the maintainer ask for?

The Testing paragraph told agents when to
add a test. Someone deciding whether to remove one had to look elsewhere.
The maintainer asked the author to make four cases and the conditions for deletion
visible in that paragraph without making the file longer.

Two architecture decision records (ADRs) explain the constraints.
[ADR 0212][budget] describes how the cost of repeated instructions
accumulates each time an agent reads them. [ADR 0264][coverage]
explains how a test can duplicate another check while still protecting one
thing on its own. That distinction matters when a reviewer asks what would
catch each part of a failure after a test goes away.

### What changed?

The author shortened five passages in `AGENTS.md`. For example, the author
kept the `Full policy` reference to the spec guide and removed the definitions
of a product requirements document (PRD), a spec, an ADR and the tracker.
A table in the guide already told readers that the spec answers the
question “How will we verify this?”

The five cuts freed 556 bytes for 531 bytes of guidance. The author
also changed a singular noun in ADR 0264 to the plural and added the
archived spec. **No tests changed.** A test that looked for the new sentence
would fail on a harmless rewrite and pass if someone kept the sentence but
removed the only test of a behavior. The existing size check measured the
budget. A reviewer had to check the meaning.

The PR description reports 24,341 and 24,316 bytes for the working branch.
On `main`, the file shrank from 24,254 to 24,229 bytes. Both comparisons
show the same 25-byte reduction. The figures come from the private history
before 0.1.0, so you cannot check them in this repository.

### Who checked the change?

1. **An independent local reviewer.** The builder reports the judge's
   findings near the end of the PR description. The judge checked all five
   cuts against the remaining sources and compared the new text with the
   decision. The judge found no blocker and raised four concerns. For
   example, listing four cases could make them look exhaustive when there
   were nine. The author left the details at the cited sources.
2. **The GitHub reviewer.** In a separate review, Claude also found
   no blocker. Its minor comment concerned the spec paths. The
   PR received the `claude-approved` label.
3. **GitHub Actions.** The `check`, `db-int` and `vrt` jobs passed, among
   others. GitHub recorded the merge on 13 December 2026 (UTC).

### Where do I look today?

- **Can I remove this test?** Start with Testing under
  [Conventions](../../AGENTS.md#conventions).
  A later change moved the detailed instructions into
  [Retiring a test](../rules/test-retirement.md).
  That file gives the nine cases, their exceptions and the procedure. The
  [decision record][coverage] explains why.
- **Where should I write the acceptance criteria?** The
  [spec guide](../spec-driven-development.md) covers verification and archiving.
  Its former table now has a counterpart in
  [Document kinds](../README.md#document-kinds).
- **Who owns the next step?**
  [The loop](../../harness/.apm/skills/loop-issues/references/LOOP.md) describes approval,
  dispatch and merge. The `unit` and `review` entries below lead to the
  builder's and judge's instructions. The [current CI workflow](../../.github/workflows/ci.yml)
  shows how `check` combines `check-rest`, `check-backend`, `vrt` and `harness`.
  For an older PR, use its own checks tab to see what ran.

## Choose a skill

A skill is a written procedure for an agent. Each name below links to its
original in [the harness](../../harness/.apm/skills/). As
[ADR 0250][distribution] explains, Agent Package Manager distributes the
instructions to [Claude Code](../../.claude/skills/) and [Codex](../../.agents/skills/).
The [harness rules](../rules/agent-harness.md) describe how those copies stay
in sync. The [scripts](../../packages/harness/src/) do the mechanical work.
For example, `unit-activity.mjs` reads the branch and PR evidence shown in
[Observe unit activity](README.md#observe-unit-activity).

The examples show a name and its inputs. They are illustrations, and some
would write issues or open a PR. The [contribution guide](../../.github/CONTRIBUTING.md#from-a-report-to-a-verified-fix)
shows the same path without an agent. The [spec guide](../spec-driven-development.md#where-does-the-plan-live)
says where a plan lives. Angle brackets stand for the whole URL of a GitHub
issue or label in this repository. `next`, `loop-issues` and `group-issues`
take the URL of [any set of issues](../../harness/.apm/skills/loop-issues/references/ISSUES.md#resolve-a-scope),
such as a Project or an issue search, wherever an example shows a label.

**Explicit only** means that the skill sets `disable-model-invocation: true`
and its linked Codex policy disables implicit invocation. A caller can name
the skill. The caller still needs the appropriate access and any approval
the procedure requests.

### Plan and select work

- [seed-issue](../../harness/.apm/skills/seed-issue/SKILL.md) takes one
  bounded request, for example `seed-issue "Fix the broken link in the setup guide"`.
  It returns a new or existing issue URL for `loop-issues`. It stops
  if the request is too large for one unit.
- [seed-project](../../harness/.apm/skills/seed-project/SKILL.md) starts a
  broader investigation, for example `seed-project "Audit setup and upgrade documentation"`.
  It returns the URL of a GitHub Project for the loop. Research issues feed a
  consolidation issue that fixes the implementation wave. Its draft meets
  Gate 1 like any other draft; put the `needs-human` label on it when you
  want an autonomous run to hold it for you. Once your answer in the
  session settles the question, the run records it and removes the label.
- [group-issues](../../harness/.apm/skills/group-issues/SKILL.md)
  ([explicit only](../../harness/.apm/skills/group-issues/agents/openai.yaml))
  combines related unstarted work. With `group-issues <label URL> --keep-states`,
  it proposes groups and waits for approval before writing. It reports the
  parents and members to the caller. The loop can request this with `--group`.
- [next](../../harness/.apm/skills/next/SKILL.md) answers “What is ready?”
  For example, `next <label URL>` reports an eligible issue and its
  key, or explains why none qualify. Selection ends there.
- [loop-issues](../../harness/.apm/skills/loop-issues/SKILL.md) coordinates
  delivery. With `loop-issues <label URL> --max-units 1`, the driver
  asks `next` for work, can start one unit and follows it through approval,
  review and merge or reports where it stopped.
  It carries only issues whose author can write to the repository, and
  reports the ones that it left.

### Write down a decision or a plan

- [prd](../../harness/.apm/skills/prd/SKILL.md) drafts the problem, audience
  and success measures for an initiative. `prd <issue URL>`
  stops at the product brief for approval before a spec.
- [spec](../../harness/.apm/skills/spec/SKILL.md) defines one change and how
  to check it. `spec <issue URL>` returns a draft for approval or explains why a
  one-sentence change can skip it.
- [add-adr](../../harness/.apm/skills/add-adr/SKILL.md) records a new durable
  choice. For example, `add-adr "Use a shared format for build reports"`
  creates the record and index entry. The author documents alternatives,
  places any resulting rule in its own home and regenerates affected outputs.

### Build and check a change

- [unit](../../harness/.apm/skills/unit/SKILL.md) handles one assignment.
  The driver sends `unit <issue URL> draft` to one agent and, after approval,
  `unit <issue URL> build` to another with the worktree and approved spec.
  The builder uses `ship-issue`, gets independent review and hands the open
  PR back to the driver.
- [ship-issue](../../harness/.apm/skills/ship-issue/SKILL.md) covers the
  mechanics of shipping. In the assigned checkout, `ship-issue <issue URL>`
  guides the builder through local checks, signed-off commits and PR
  creation. The driver monitors CI for a loop-owned PR.
- [review](../../harness/.apm/skills/review/SKILL.md) checks the current
  diff. The builder gives a fresh agent the proposed PR body, the approved plan and the core checkout and asks
  for `review`. The judge runs local checks and returns blockers and minor
  findings to the builder.
- [verify](../../harness/.apm/skills/verify/SKILL.md) exercises a visible
  change. For `verify <issue number>`, the agent drives the running app in a browser
  and passes evidence to a fresh judge for a verdict on each criterion.
- [agent-runtime](../../harness/.apm/skills/agent-runtime/SKILL.md) is a
  reference that other skills read. For example, after a tracker write loses
  its reply, the driver reads “Tracker writes” to reconcile the result before
  resuming the same operation.

### Investigate failures and schedules

- [sweep-quality-issues](../../harness/.apm/skills/sweep-quality-issues/SKILL.md)
  investigates nightly or local evidence. For example, run
  `sweep-quality-issues <quality-bug label URL> --diagnose 3 --max-units 1`.
  You can also supply the URL of one issue. The sweep checks up to three new
  signals, can start one repair and verifies the originals after merge.
  See [GitHub scope and replay](../../packages/evals/README.md#github-scope-and-lifecycle-helpers).
- [compound-learning](../../harness/.apm/skills/compound-learning/SKILL.md)
  assesses a verified repair. For example, the builder supplies a sanitized
  failure, correction and verification result, with
  `--harness-scope <quality-harness label URL>`. A validated gap in a
  procedure goes to `sweep-quality-issues`. With no new material it stops.
- [file-main-reds](../../harness/.apm/skills/file-main-reds/SKILL.md)
  ([Codex policy](../../harness/.apm/skills/file-main-reds/agents/openai.yaml))
  finds failures on `main` that no PR waits on. Claude's Skill tool can
  start it only for the configured scheduled task. For another target,
  invoke the slash command directly in Claude or name the skill explicitly
  in Codex.
  `file-main-reds <label URL>` checks for existing issues, files
  missing ones and reports the results. A separate loop handles diagnosis.
- [apply-update-verdicts](../../harness/.apm/skills/apply-update-verdicts/SKILL.md)
  carries this repository's open Renovate pull requests once a day. It runs
  [`update-apply.mjs`](../../packages/harness/README.md#members) once and
  reports the lines it prints. That script runs no model: it has the isolated
  update reader read a head, puts the reader's patch on the pull request's
  branch, or merges on the reader's word, each inside fixed bounds. It also
  asks Renovate by a label to rebuild a head that is red only because `main`
  was red, and puts `needs-human` on a pull request it cannot move. In a
  repository that has no update reader it writes those two labels alone and
  prints `no-reader` for a green head
  ([ADR-0209](../decisions/0209-a-process-that-reads-text-or-runs-code-an-outsider-wrote-holds-no-maintainer-credential-and-no-repository-secret-and-what-it-produces-is-applied-as-data.md)).
  The session opens no Renovate pull request itself. A pull request that
  carries a patch waits for the maintainer's own merge.
- [reconcile-schedules](../../harness/.apm/skills/reconcile-schedules/SKILL.md)
  ([explicit only](../../harness/.apm/skills/reconcile-schedules/agents/openai.yaml))
  makes a machine's registrations equal the committed definitions. It reads
  the open Claude account and every account's tasks itself, then creates,
  updates, resumes or pauses the open account's tasks and reports what it
  did. It asks nothing. A [schedule definition](../../harness.config.mjs)
  alone tells you neither whether a task was registered nor whether it ran.
  Claude keeps scheduled tasks per account and starts only those of the
  account that is open, so type `reconcile-schedules` once under each account
  you use: it changes only the open one and shows the others by a short label.
  Type it in a session opened in the main checkout without a worktree: a task
  it creates keeps the folder of that session. Each task is shown by its
  definition's title.

### What changed since the audit?

The audit covered 16 skills. The next change to the directory kept all
16 and added `file-main-reds` as the seventeenth. It moved the job of
filing issues for failures on `main` from `loop-issues` to the new skill
and taught `reconcile-schedules` to compare models. The other 14 original
skills were unchanged.

[budget]: ../decisions/0212-operating-docs-carry-rules-not-evidence-one-home-per-rule-forensics-live-in-the-adr-and-every-operating-doc-fits-one-byte-budget.md
[coverage]: ../decisions/0264-a-guard-a-test-a-ci-job-a-check-a-hook-a-tool-or-a-standing-rule-is-added-only-for-a-break-that-no-existing-guard-reddens-and-is-retired-by-naming-the-guard-that-replaces-it-and-breaking-it.md
[distribution]: ../decisions/0250-shared-harness-distribution-skills-and-hooks-ride-apm-packages-the-scripts-closure-rides-the-published-matchwire-harness-the-pure-copy-ci-lanes-ride-reusable-workflows-and-a-consumer-adapts-only-through-whole-file-skills-and-harness-config-mjs.md
