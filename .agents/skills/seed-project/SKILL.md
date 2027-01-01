---
name: seed-project
description: Seed a GitHub Project of issues from one free-text instruction — one research issue per perspective plus one consolidation gate — so `loop-issues` can carry it from audit through filing to implementation. Writes issues only; no source edits.
argument-hint: ["<instruction>"]
disable-model-invocation: false
---

# Create or find a project

A project is a GitHub Project and the issues in it. Take one instruction and
return the Project's URL for `loop-issues`. Write only that Project
and its issues. Follow
[GitHub Issues as the tracker](../loop-issues/references/ISSUES.md), and
`agent-runtime` for writes and partial recovery.

- **You** create the Project, one issue to consolidate the findings and
  one research issue per perspective.
- **Auditors** run later in the loop. Each files one improvement per
  finding.
- **The consolidation unit** proposes which improvements to keep and
  in what order. Once it applies the approved plan, the loop can start
  implementation (ADR-0218).

Use the assigned `--file-as` state for every issue you create (`todo`
by default or `backlog`). Each auditor gets its own state from the
assignment. Leave the state out of the instructions for auditors.

## 1. Look for this instruction

The consolidation issue of a project holds the instruction verbatim in a
code block and names the Project's URL. Search for it as `seed-issue` step 1
says. If you find it, return that URL. If the project is incomplete,
create only the missing issues first. If a project merely covers similar
ground, mention it in your report and continue.

## 2. Divide the research

Read `AGENTS.md` and the guidance it names for structure and specs. In the
core, use the package map in the README and
`docs/spec-driven-development.md`.

Choose as few perspectives as those boundaries allow. Each must fit
one full audit by a fresh agent. When two audits share a boundary,
describe both sides in each audit and assign each finding to one auditor.

Before creating anything, apply `seed-issue` §New issues to each audit
and the consolidation issue. If an audit belongs to another repository,
name it in your report and leave it out. If a required source is missing,
report the gap and stop before any write.

## 3. Create the Project and the consolidation issue

1. Create the Project for the owner of this repository with
   `gh project create --owner <owner> --title '<title>' --format json --jq '{number, url}'`.
   The title states the instruction and month.
2. State the purpose in a few sentences with
   `gh project edit <number> --owner <owner> --readme '<purpose>'`.
   `loop-issues` reads it to decide what belongs here. A new Project is
   private. If this repository is public, add `--visibility PUBLIC`, so that a
   reader of an issue can open it.
3. Show it on the repository's page with
   `gh project link <number> --owner <owner> --repo <repo>`.
4. File the consolidation issue in the Project and **leave it in
   Backlog**, so that no loop can take it before its blockers exist. Its
   body includes the Project's URL, the exact instruction in a code block, the perspectives
   and their shared boundaries. Explain that audits run independently,
   consolidation follows all audits and implementation follows the
   approved order.

In every issue, describe the work and its evidence. Leave approval, human
decisions and stop conditions to the current `LOOP.md` and `loop-issues`,
since those rules can change before the work starts.

## 4. File the audits

Use `unit` §Research-only units and the task form in `seed-issue` for
each perspective. Give each auditor three things.

- **Scope.** Name the paths and ADRs to use as the source of truth.
- **Report.** Order findings by severity and give evidence paths.
  Require a “Checked, no problem” list so readers can tell
  which areas the auditor checked.
- **Filing instructions.** For each finding, apply `seed-issue`
  §New issues again. File one issue at the destination that `loop-issues`
  §Where to file new issues gives. That is this project for a finding
  inside its purpose. Put “Fix now” or “Fix later” in the title of an issue
  filed here. Set the links as shown below. Report a finding that belongs
  to another repository, or that must not be public, instead of filing it.

File each audit in the Project with the assigned state.

## 5. Connect the issues

Set every audit as a blocker of the consolidation issue and read the
blockers back. Then give that issue the assigned state. Connect the issues
in this direction.

| Issue that holds the field    | Blocked by     | Related to              |
| ----------------------------- | -------------- | ----------------------- |
| Each audit                    | No other audit |                         |
| Consolidation                 | Every audit    |                         |
| Each improvement, filed later | Consolidation  | The audit that found it |
| Each bug with the bug label   | Nothing        | The audit that found it |

Always name the issue that holds each field (ADR-0218).

A finding that goes to the bug label is not an improvement of this
project. Give it no row in the consolidation's plan.

After the audits, the consolidation drafter writes a research plan with
one row per improvement. Require a choice to keep or retire it, its
priority and any blockers needed to order merges. The drafter
names any decisions the maintainer must make once the findings are known.

Gate 1 reviews that plan. Add `needs-human` to the consolidation issue
only if the instruction asks the maintainer to decide the plan
(`seed-issue` §New issues). The builder applies the approved
table. Completion unblocks the improvements.

## 6. Return the Project URL

Include every issue number with its role or perspective, the shared boundaries
and what you chose to leave out. Explain that the maintainer can stop the
run at consolidation by adding `needs-human` to that issue by hand.
