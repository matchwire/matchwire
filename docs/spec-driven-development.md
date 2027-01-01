# Spec-driven development in matchwire

## Public review

Every author uses the [PR template](../.github/PULL_REQUEST_TEMPLATE.md).
Follow [Contributing](../.github/CONTRIBUTING.md#pull-requests) for the
public evidence that reviewers can repeat from core alone. Use the gate
below to decide when to give full details (ADR-0009).

## Product PRDs (initiative level)

For new product value a user would notice, draft one product requirements
document (PRD) for the initiative. Explain the problem, audience and
success measures. Use `prd/_template.md` and get approval before drafting specs.
Skip the PRD for tooling, infrastructure and internal work (ADR-0051).
Plan one issue at a time as prerequisites land.

## When to write a spec (the gate)

Most issues need no spec. As a rule of thumb, skip it if one sentence
describes the diff.

- **Write a spec** when a change spans files or packages, touches a
  contract, carries high consequences or leaves the approach uncertain.
  Contracts include `packages/schema`, MCP tools and how a product LLM
  feature behaves. Authentication, matching and candidate or company
  data are examples where mistakes have serious consequences.
- **Skip the spec** for routine changes to one file, configuration,
  documentation or dependencies, and for trivial fixes.

For example, fix a typo in a tool description directly. If you change
which arguments the tool accepts, write a spec for the contract change.

## Where does the plan live?

Core holds no plan files. `pnpm specs:check` rejects them. The place
depends on where the work came from.

| Which work?                                        | Plan                                    | Branch                                |
| -------------------------------------------------- | --------------------------------------- | ------------------------------------- |
| An issue of this repository                        | One comment on that issue               | `feature/gh-<repository id>-<number>` |
| Work that a maintainer assigned with a branch name | A private worktree of matchwire-ee (EE) | The exact name that they assigned     |

Keep each spec under about four pages. Split longer work at a boundary
that can ship independently.

### Plan an issue of this repository

Anyone can follow this procedure with this checkout and GitHub alone.

1. Write the spec from [`specs/_template.md`](../specs/_template.md) in a
   file outside the checkout. For an initiative, use
   [`prd/_template.md`](../prd/_template.md) and make the issues that
   deliver it sub-issues of the initiative's issue.
2. Post it as one comment with `gh issue comment <issue-url> --body-file <file>`.
   The comment is public. If the plan needs a private detail, stop and ask
   a maintainer to assign the work privately.
3. Record an approval with the comment's URL and its `updated_at` time from
   `gh api repos/matchwire/matchwire/issues/comments/<id>`. If the scope
   changes, edit the comment and get a new approval before building.
4. Give the independent judge the comment's URL. The PR describes the
   behaviour and evidence on its own, so a reader need not open the plan.
5. After the merge, comment the results per criterion and
   [finish the unit](../harness/.apm/skills/ship-issue/references/ISSUES.md#finish-a-unit).

### Plan assigned work in EE

The rest of this page is the external plan policy for that work. Use EE's
own templates.

| Plan       | Template in EE       | Destination in EE    |
| ---------- | -------------------- | -------------------- |
| Initiative | `prd/_template.md`   | `prd/core/<name>.md` |
| Issue      | `specs/_template.md` | `specs/<name>.md`    |

EE's instructions give `<name>`. Apply core rules to core changes and EE's
instructions to work in EE. In core's branches, commits and PRs, name only
the assigned branch. This policy leaves other repositories' own plans in
place.

## Division of labor — do not duplicate

Track the state of public work in its issue, and the state of assigned
work in EE. Keep private links and internal evidence in EE. Explain durable
decisions in public [ADRs](decisions/). See [Document kinds](README.md#document-kinds).

## The one non-negotiable discipline

Keep the approved intent, implementation, public description and tests
aligned throughout the unit. For work planned in EE, use the following
procedure even on restart.

### Start or resume

1. Fetch both origins. Check both main branches, active local and remote
   branches, open PRs and stacks, and uncommitted work in all worktrees.
   Check both destinations and the archive by issue **and path**. Two
   records can share a key. Check the PRD's linked specs as well.
2. In EE use `just worktree <name> <branch>` for a free branch,
   or resume the recorded worktree. Record the owner, core base and
   paths, and EE branch, paths and commit in EE. Preserve a separate
   approved revision for each plan and the latest revision for evidence.
   Pass this private record across agents. Verify both heads, file
   contents and local edits against it before writing or resuming.
3. If access fails, a name is occupied or a revision differs unexpectedly,
   stop the affected work. Preserve both versions and all local edits.
   Restore access, compare with the owner and reconcile before resuming.
   Never overwrite another draft or put a fallback in core.

### Draft and approve

Use EE's `prd` skill or `spec` directly in EE. Link the issue and PRD privately.
Include the applicable core declarations and both canon declarations
from EE's template. For each criterion give a verifier, including for
exceptions. Probe open PRs in both repositories and run
`pnpm exec mw-neighbor-scan` in EE. Include its output in the active
spec. Run `node --test scripts/specs-scan.test.mjs` there before the
first spec commit and again at build and before archival (ADR-0180).
Check that the sweep includes this file. A green core check cannot
establish that.

Commit with sign-off and push in EE. Record approval against the
committed revision at each gate. After approval the builder checks
both heads again and claims the build on the core branch. Update the
plan in EE when intent changes. Renew approval for changed scope
before implementing it. Keep the previous approval and record what
changed, including any rescan.

### Review and verify

Give the independent judge the proposed public body and core diff.
First review them using only public inputs. Separately compare with
the approved plan and record results and gaps per criterion in EE.
For changed behavior, break it to confirm a cited existing check
fails (ADR-0264). Commit and push the evidence in EE. Recheck the
published body against the final diff and after each edit.

### Complete in EE

1. Prefer to open the EE completion PR after the sole or final core PR
   merges. Create **any** earlier EE PR with `gh pr create --label do-not-merge`
   in one call. Keep the spec active on cancellation, a partial stack
   or uncertain status. A closed PR or green CI cannot prove a merge.
2. As merge owner, compare the expected series with GitHub. For each
   layer run `gh pr view <number> --repo matchwire/matchwire --json url,headRefOid,state,mergedAt,mergeCommit`.
   Check the reviewed head, `state=MERGED`, timestamp and merged revision.
   Save the raw results, final PR and revision in EE with verification
   results and remaining work. For research with no core change, record
   acceptance of the report and findings instead. Use the EE completion
   PR for review and Gate 2. Open no empty core PR.
3. Only then set `status: shipped` and use `git mv` to move the spec to
   `specs/archive/` in EE (ADR-0112). Update the PRD's links to the
   archived path. Mark the initiative shipped only when all its work
   is complete. For a PRD without a spec, retain the same evidence in
   the PRD. If neither plan exists there is no EE completion PR.
4. Run EE's checks including `pnpm specs:check` and use its review and
   merge process. Clear only satisfied holds. Confirm the EE PR merged
   and verify the recorded files on EE main before recording completion
   or cleaning either checkout. After interruption read the same record,
   both refs and existing PRs first. Resume the first unfinished step.
   Never duplicate a PR or move a file twice.

Core's `pnpm specs:check` rejects every file under `prd/` and `specs/`
except the README and template of each and `specs/archive/.gitkeep`.

### Switch existing work

The change introducing this policy finishes its own spec under the
previous procedure. Before releasing its hold, refresh both heads.
Inventory every active plan, worktree, draft branch and open stack,
including the transition itself. Record each writer, path, revision,
approval, criteria, results and remaining work privately. Have each
writer finish under the previous procedure or confirm one handoff
against the latest EE version. Preserve EE edits. Verify that the
writer can resume there and that no old branch can restore a core plan.
Immediately before merge refresh refs and check additions and renames
again. Hold on any unresolved writer or revision. Pass the actual
merged revisions to the owner who checks the transfer.

## Graduating (when to adopt OpenSpec)

Stay lightweight until **any** of these appears, then adopt **OpenSpec**
(`@fission-ai/openspec`, MIT, self-host, Claude/AGENTS.md-aware, delta + archive
model):

1. A shared "constitution" recurs across many features (same preamble in every
   spec).
2. Manual drift review stops scaling — you need automated spec↔code checks.
3. Parallel agents need a shared spec protocol.
4. High-consequence surfaces multiply (auth, billing, external API
   contracts).

Not the others, and why:

- **GitHub Spec Kit** (MIT, ~115k★): `constitution.md` duplicates `AGENTS.md` +
  ADRs (two sources of truth); no Turborepo/workspace awareness; no lite mode
  (review overhead on small changes).
- **Kiro / Tessl**: proprietary, no self-host → conflict with AGPLv3 / self-host.
  Their conventions (EARS, steering) are copied into `specs/_template.md`; the tools
  are not adopted.
- **BMAD-METHOD** (MIT, ~50k★): multi-persona, ~2-month learning curve, weak on
  monorepos, high token cost — overkill for solo.

## References (2026-06)

- Böckeler / Fowler — SDD ladder (spec-first → anchored → as-source):
  https://martinfowler.com/articles/exploring-gen-ai/sdd-3-tools.html
- Sean Grove, "The New Code" (spec as durable artifact):
  https://www.youtube.com/watch?v=8rABwKRsec4
- OpenSpec: https://github.com/Fission-AI/OpenSpec
- GitHub Spec Kit: https://github.com/github/spec-kit
- AGENTS.md standard: https://agents.md/
