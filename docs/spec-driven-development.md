# Planning a change to matchwire

**Contributing from a fork?** Describe the change and how you tested it
in the [pull request](../.github/CONTRIBUTING.md#pull-requests). If you
want feedback before you start, discuss the behavior on the issue.
You do not need a separate plan or a particular branch name.

## Public review

A reviewer should be able to reproduce the result with this checkout
and the information in the [PR template](../.github/PULL_REQUEST_TEMPLATE.md).
State what people can do before and after the change. Include an example
at the boundary, the expected outcome and what you observed. If the
behavior changes during review, update the PR, tests and relevant guides.

For example, if a hiring team closes a job, can a candidate still apply
from a tab that was already open? Show how to reproduce that case and
whether the application was recorded. A screenshot of the closed job
alone cannot answer the question.

## Planning a public issue as a maintainer

The following steps apply when a maintainer directs work on an issue.
Use the issue to agree on scope before implementation. Keep the PR
self-contained even when there is an approved plan.

### Product PRDs (initiative level)

For new product value, explain whose problem the initiative solves and
how you will measure success. Start from the [product brief](../prd/_template.md)
and get approval before drafting a spec. Link the issues that deliver the
initiative as sub-issues. Skip the brief for infrastructure and tooling.
Plan one change at a time as its prerequisites land.

### When to write a spec (the gate)

Write a [spec](../specs/_template.md) for a change that spans files or
packages, alters a contract, involves significant risk or leaves the
approach uncertain. A change to the inputs of an MCP tool needs a spec.
A typo in its description does not. For routine edits to documentation,
configuration or dependencies, skip the spec if one sentence describes
the change.

### Where does the plan live?

Publish the plan as one comment on the issue. Leave plan files out of
the source tree. Describe one change that can ship independently and
split a plan that would run beyond about four pages.

1. Draft the comment outside the checkout. Include the affected actors,
   applicable design rules and a way to verify each outcome and exception.
   Check for overlapping work before asking for review.
2. Post it with `gh issue comment <issue-url> --body-file <file>`. Keep
   personal data and confidential material out of the comment. If the
   work cannot be described publicly, stop and consult the maintainer.
3. Record the approved comment URL and its `updated_at` from
   `gh api repos/matchwire/matchwire/issues/comments/<id>`. Check that
   revision again before starting or resuming. If the scope changes,
   edit the comment, repeat the relevant checks and renew approval.
4. Have an independent reviewer assess the proposed PR using public
   evidence, then compare the result with the approved comment. Recheck
   the published description after edits.
5. Verify the merged revision against each criterion, comment with the
   results and [finish the issue](../harness/.apm/skills/ship-issue/references/ISSUES.md#finish-a-unit).
   The approved comment stays with the issue.

For an assigned branch without a public issue, follow the instructions
that came with the assignment for planning, approval, recovery and
completion. Keep the same standard of evidence in the public PR.
