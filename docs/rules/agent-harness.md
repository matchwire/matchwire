# The agent harness and tools that write agent files

Use this guide to change skills, hooks, scheduled runs or development
tools that write agent files. Start with the source for your task.

## Triage a report

For maintainers reviewing [community reports](../../.github/CONTRIBUTING.md#community-reports):

- Confirm the problem and correct the issue type. Use `help wanted` to invite
  contributions and `good first issue` for a small, well-described change.
- Keep one discussion for duplicates. When a daily check confirms the same
  defect, link subsequent reports to the first issue. Use `quality-bug` for
  confirmed product defects. Use synthetic evidence in automated reports.
- Before delegating work, apply the [author and comment checks](../../harness/.apm/skills/ship-issue/references/ISSUES.md#whose-words-can-direct-the-work).
  Restate verified facts and acceptance criteria in your own linked issue
  when the original report cannot direct an agent.
- Review a fork's PR yourself. Automated review skips forks. If you carry
  commits onto a repository branch, preserve authorship and sign-offs
  and link both PRs. Request a separate signed-off commit for each human
  contributor. A co-author trailer alone does not trigger the CLA check.

## Edit a skill or hook

Edit the `harness/` APM package. Use `harness/.apm/skills/` for procedures
and `harness/.apm/hooks/` for hooks.
The package holds the skills that deliver one issue. Skills that plan, select
or loop over issues belong to the repository that runs them.
[Deliver one issue](../../harness/.apm/skills/ship-issue/references/DELIVERY.md)
is the driver's guide. [GitHub Issues as the tracker](../../harness/.apm/skills/ship-issue/references/ISSUES.md)
beside it defines states, claims and trusted authors for every skill.

1. Write each skill in a plain `SKILL.md`. Use the name without a prefix,
   such as `review`, when referring to a procedure in a skill or document.
2. Set `disable-model-invocation` to `true` for explicit use or `false` to
   allow Claude's Skill tool. Disable implicit invocation in
   `agents/openai.yaml` for explicit skills.
3. Run `pnpm agents:sync` (`just sync`). It calls `apm install` to generate
   the committed copies in `.claude/skills/` and `.agents/skills/`, the hooks
   under `.claude/` and `.codex/`, and `apm.lock.yaml`. Never edit those
   copies. `pnpm agents:check` fails when they differ from the source.

Edit `.codex/config.toml` by hand.

## Run a harness script

- **In this repository**, run `node packages/harness/src/<name>.mjs`.
  Keep workspace packages out of the root dependencies. Adding one there
  invalidates every Turbo task. Keep the harness out of product package
  dependencies.
- **In a repository that installs `@matchwire/harness`**, run
  `pnpm exec mw-<name>`. Pin the same release as a devDependency, in
  `apm.yml` and in workflow `uses:` references. Customize only through
  `.apm/skills/` or `harness.config.mjs`.
- **In a workflow step that is handed no registry token**, the package
  cannot be installed, so run an entry that is not a bin with
  `node packages/harness/src/<name>.mjs` from a checkout of this repository
  at the tag of the pinned release.

## Schedule a run

A contributor defines when to run a skill. The skill records each start.
Only the maintainer can register a task on a machine.

### Contributor: define the schedule

Put schedules specific to this repository under `schedules.entries` in the
root `harness.config.mjs`. Every repository that uses the harness inherits
the defaults in `packages/harness/src/harness-config.mjs`.

- Use the entry key as the run's ID. Set `cron` for the machine's local
  time and `staleAfterHours` for the maximum age of the last start.
  A new entry defaults to 48 hours.
- Choose one `runtime`, either `claude` (the default) or `codex`.
  If you specify a `model`, choose one for that application.
- Write `prompt` as one line with `/skill-name` followed by its arguments,
  separated by single spaces. The reader rejects other forms. For a new
  entry without a prompt, it uses `/<id>`.

### Skill: record the start

Record the start first with `mw-scheduled-runs record <id>`.
A missing or stale record makes `renovate-liveness` fail.

| Which skill runs?                                            | Where does the ID come from?                                                   | Example                                                                      |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| A skill dedicated to one schedule                            | Record the skill's own name.                                                   | `repair-main-reds` records `repair-main-reds`.                               |
| A skill that takes arguments and can serve several schedules | Always pass `--scheduled-run <id>` in the prompt. Record only the supplied ID. | A skill that is given `--scheduled-run weekly-audit` records `weekly-audit`. |

### Maintainer: register the task in Claude

Before rolling out a run that carries issues, check that the labels it reads
exist. `repair-main-reds` reads `main-red`. CI checks each run's start.

In a session opened in the main checkout, type `reconcile-schedules` under
each Claude account you use on that machine. Only the open account runs
its tasks. The command applies the definitions without confirmation.
It neither reads nor changes Codex automations.

- The first account uses `<taskPrefix><id>`. Later names add `-<n>` from 2.
  Here `mw-repair-main-reds` and `mw-repair-main-reds-2` both show
  `mw-repair-main-reds`, the default `<taskPrefix><id>` title. An optional
  `title` applies to every account.
- Create only in main. The command deletes this checkout’s worktree tasks,
  second tasks and the tasks whose definition is gone.

## Let CI file the failures on `main`

`main-reds.yml` files them once a day, without a model. Never file
one by hand or from an agent's session.

- Each workflow file and job name is one issue with the label `main-red`, the
  type `Bug` and the status Todo. Its author is `github-actions[bot]`.
- The issue names its failure in a line such as ``- Key: `ci.yml#vrt` ``. Keep
  that line when you edit the body. To let one issue cover a second failure,
  add a line with the second key to it.
- While the issue is open, no failure of that key is filed. Before you close
  it, read the newest runs of the job, because a second cause can hide
  behind the first. A failure that starts after the close is filed again.
- To see what the workflow would file, run
  `REPO=<owner>/<repo> node packages/harness/src/main-reds-file.mjs 48`. It
  writes nothing without `--write`. Leave `--write` to the workflow, because
  the issue would carry your name.

## Keep a failed deploy out of public issues

Never file a red job of `deploy-prod.yml` as an issue of this repository.
A public history of failed production deploys is operational incident
content. `mainReds.unfiledWorkflows` in `harness.config.mjs` names
that workflow, and the filing only counts its failures in its log.
`repair-main-reds` reports their number and time to the maintainer. The
maintainer repairs a cause in this repository's code through an ordinary
issue that describes the defect and leaves the deploy out.

## Configure development tools

Disable features that write agent files, stop a command to instruct an
agent or open an agent endpoint without a request. This includes Next.js
in `apps/docs`. Never commit or git-ignore instructions generated by such
a tool, because they create a second source of instructions.

List an endpoint in `.mcp.json` before using it. This file lists Context7, the
development server for library documentation. An agent reads and writes
issues with `gh`. The product's MCP server lives in the app.
