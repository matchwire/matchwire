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
  [Deliver one issue](../../harness/.apm/skills/ship-issue/references/DELIVERY.md) describes approval,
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
issue or label in this repository.

These skills deliver one issue that a maintainer chose. Maintainers plan and
order the work privately, so no skill here selects the next issue.

**Explicit only** means that the skill sets `disable-model-invocation: true`
and its linked Codex policy disables implicit invocation. A caller can name
the skill. The caller still needs the appropriate access and any approval
the procedure requests.

### Write down a decision or a plan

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
  creation. The driver follows its [delivery guide](../../harness/.apm/skills/ship-issue/references/DELIVERY.md)
  from the claim through approval, CI and merge to the record of the result.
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
- [repair-main-reds](../../harness/.apm/skills/repair-main-reds/SKILL.md)
  carries the open issues labelled `main-red`, which a CI job files when a job
  on `main` fails and no pull request waits on it. `repair-main-reds` takes no
  argument. A scheduled task starts it once a day, and it carries one issue
  after another through `unit` to a merged repair. It works unattended and
  reports the decisions that it held for the maintainer.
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
  did. It also pauses a task whose definition left the config. It asks nothing. A [schedule definition](../../harness.config.mjs)
  alone tells you neither whether a task was registered nor whether it ran.
  Claude keeps scheduled tasks per account and starts only those of the
  account that is open, so type `reconcile-schedules` once under each account
  you use: it changes only the open one and shows the others by a short label.
  Type it in a session opened in the main checkout without a worktree: a task
  it creates keeps the folder of that session. Each task is shown by its
  definition's title.

[budget]: ../decisions/0212-operating-docs-carry-rules-not-evidence-one-home-per-rule-forensics-live-in-the-adr-and-every-operating-doc-fits-one-byte-budget.md
[coverage]: ../decisions/0264-a-guard-a-test-a-ci-job-a-check-a-hook-a-tool-or-a-standing-rule-is-added-only-for-a-break-that-no-existing-guard-reddens-and-is-retired-by-naming-the-guard-that-replaces-it-and-breaking-it.md
[distribution]: ../decisions/0250-shared-harness-distribution-skills-and-hooks-ride-apm-packages-the-scripts-closure-rides-the-published-matchwire-harness-the-pure-copy-ci-lanes-ride-reusable-workflows-and-a-consumer-adapts-only-through-whole-file-skills-and-harness-config-mjs.md
