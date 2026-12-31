---
name: seed-issue
description: Seed one GitHub issue from one free-text instruction for `loop-issues` to carry. Writes issues only; no source edits.
argument-hint: ["<instruction>"]
disable-model-invocation: false
---

# Create or find one issue

Take one instruction and return the URL of one issue of this repository.
`loop-issues` uses that URL as its scope. Write only issues. Follow
[GitHub Issues as the tracker](../loop-issues/references/ISSUES.md), and
`agent-runtime` for writes and recovery (ADR-0218).

## 1. Has someone already filed this instruction?

Search open and closed issues with
`gh issue list --state all --search '"<phrase>" in:body' --json number,url,body,author`
for two distinctive phrases of at most five words each. The search index
can lag, so also read the issues created in the last hour. Read each
candidate's body. Look for the exact instruction in a code block, in an
issue whose author can write to the repository.

If you find the instruction, return that issue's URL and stop. Repeating
the request resumes the same work. Leave the title and issue unchanged.

## 2. Can one unit do the work?

Check the affected code and dependencies. Can one agent deliver a single
outcome that a reviewer can assess as a whole? A fix and its generated
copies can fit one unit. Independent audits followed by consolidation,
or changes that need separate decisions and builds, take several units.

If the work needs several units, explain why and create no issue.
Only a `loop-issues --seed` assignment can then switch to `seed-project`.

## 3. Form

Apply [New issues](#new-issues) before drafting. Write `Type: PRD` on a
line of its own when the work needs a PRD. `unit` treats any other issue
as `Type: Spec`. Follow the local form. In the core, choose a template from
`.github/ISSUE_TEMPLATE/`.

- For a defect, use `bug_report.md`.
- For work already decided, use `task.md`.
- Otherwise, use `feature_request.md`.

Follow recent examples only where the rules leave a choice. Quote the
instruction verbatim in a code block. Separate what the request claims
from what you verified in the code. Give the next drafter the paths
that support your findings.

## 4. File the issue and return its URL

Run the filing scan in `unit` step 2 before creating the issue. Follow
its verdict and include the verdict in the body if you proceed. Use the
assigned `--file-as` state (`todo` by default or `backlog`). Add
`needs-human` only when the instruction asks for a human decision.

## New issues

Apply these rules whenever you create an issue, including as an
auditor, a child of a unit or the driver.

1. Before drafting the title or body, identify the scope from the request
   and evidence. Read this checkout's `AGENTS.md` index and the rules and
   forms it names for this scope.
2. File only in the repository of this checkout. If the work belongs to
   another repository, or the scope, a source or a required field is
   unclear, report the gap and defer the write.
3. Write for the public when the repository is public. Leave out personal
   data, credentials, private links, internal incidents and details that
   would help an attacker. Report a vulnerability through the repository's
   security policy. If the instruction itself holds such details, ask for
   wording that can be public.
4. Follow local rules for titles and bodies. Include every required field
   in the body even if the title gives its value. On reuse, keep the
   original title (ADR-0218).
5. Keep the caller's requirements for evidence, destination, state and
   approval.

Only the maintainer or a seed whose instruction explicitly asks for a
human decision can set `needs-human`. Gate 1 holds every labelled draft.
If you discover a question while carrying other work, leave the label
off and write the question in the body. Gate 1 applies the conditions
in `loop-issues` under `--autonomous` (ADR-0239).
