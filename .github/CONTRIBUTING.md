# Contributing to matchwire

## Community reports

[Report a security issue privately](./SECURITY.md). For other problems,
search [existing issues](https://github.com/matchwire/matchwire/issues)
and add a synthetic example if you can reproduce one. Otherwise, use the
bug report or feature request form. Contributors need only this repository.
Please follow the [code of conduct](./CODE_OF_CONDUCT.md).

Each form sets the issue type: `Bug`, `Feature` or `Task`. Maintainers
correct it when they triage a report. They mark work open to contributors
with `help wanted` and small, well-explained tasks with
`good first issue`. A report alone starts no automated work, because an
agent acts only on an issue that a maintainer wrote. A maintainer restates
an accepted report in their own issue and links yours.

When a maintainer confirms that a report and a daily check reproduce
the same defect, they keep the first issue as the place to track the
repair. They link later reports to it and share only synthetic evidence.
The `quality-bug` label identifies confirmed product defects.

## From a report to a verified fix

Everything below happens in this repository's issues and pull requests.
Follow it by hand, or let an agent carry the maintainer's steps from the claim
on with [`unit`](../harness/.apm/skills/unit/SKILL.md).

| Step      | Contributor                                                                      | Maintainer                                                                                                                                  |
| --------- | -------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. File   | Open an issue from a form.                                                       | Confirm it. Restate a stranger's report in your own issue, link the report and write acceptance criteria.                                   |
| 2. Select | Look for `help wanted` or `good first issue`.                                    | Move work that is ready to Todo. Pick by priority once its blockers clear.                                                                  |
| 3. Claim  | Comment on the issue that you are working on it.                                 | Reserve the branch and move the issue to In progress ([Claim a unit](../harness/.apm/skills/ship-issue/references/ISSUES.md#claim-a-unit)). |
| 4. Fix    | Work on a branch of your fork.                                                   | Work in the claimed worktree.                                                                                                               |
| 5. Open   | Open a pull request with `Refs #<number>` and evidence that a reader can repeat. | The same.                                                                                                                                   |
| 6. Merge  | Answer the review.                                                               | Merge once the review and checks pass. Add `verification-pending`.                                                                          |
| 7. Verify | Say if the problem remains.                                                      | Check the acceptance criteria on `main` and comment the result. Close the issue as completed and remove the label.                          |

The issue's status shows how far it is. `needs-human` marks a decision that
only a maintainer can make. If a check fails after the merge, the issue stays
open and the repair gets an issue of its own.

## Roadmap

Maintainers review public suggestions and plan the roadmap privately.
A feature request opens discussion. Use the task form only for public
work that a maintainer has agreed to take on.

## Setup

- Use the pinned Node and pnpm versions from [mise.toml](../mise.toml).
- Follow [local development](../docs/development/README.md) for installation,
  infrastructure, first-admin creation, and disposable sample accounts.
- Common tasks: `pnpm lint`, `pnpm typecheck`, `pnpm test`, `pnpm build` (or the
  `just` equivalents). See [AGENTS.md](../AGENTS.md).

## Commits

- Follow [Conventional Commits](https://www.conventionalcommits.org/). Your
  pull request's title becomes the commit subject on `main` (squash merge), and
  CI checks it with commitlint.
- Sign off every commit (DCO): `git commit -s`. Signing off certifies the
  [Developer Certificate of Origin](https://developercertificate.org/).

## Contributor License Agreement

- Contributions require agreeing to the [CLA](../CLA.md) once. In short: you
  keep your copyright, you grant the project a broad license (which is what
  lets the AGPL core coexist with the commercial edition), and
  your contribution always also stays available under the open-source license
  it was submitted under. The full terms are in `CLA.md`.
- The CLA workflow prompts on your first pull request; sign by posting the
  exact comment it asks for
  (`I have read the CLA Document and I hereby sign the CLA`).
  Signatures are recorded on the `cla-signatures` branch.
- Work that another person wrote arrives as that person's own commit, with
  their name as the author and their own sign-off. The CLA check then asks
  them to sign. If you wrote a change together, split it into a commit for
  each person.
- The CLA check does not read `Co-authored-by` lines. A line that names an AI
  tool needs nothing. If a line names a person, the reviewer asks for that
  person's part as a commit of their own.
- Keep a pull request to 100 commits or fewer. The CLA check reads no more,
  so it fails a longer one. Combine your own commits or split the pull request.
- The CLA supplements the per-commit DCO sign-off above; both are required.

## Pull requests

Use the [PR template](PULL_REQUEST_TEMPLATE.md). You can contribute
with only the core checkout and GitHub. You need no plan or private
access. Maintainers follow the same public review process.

For changes that meet the [spec threshold](../docs/spec-driven-development.md#when-to-write-a-spec-the-gate),
describe the behavior and evidence in the PR. Give enough public inputs
for another reader to repeat every check. Keep private plans, links,
personal data and internal evidence out of the PR. If intent changes,
update the description, tests and applicable public ADR in the same PR.
A typo needs only a summary and any applicable translation review.

For example, suppose a command accepts only a single positive page size.
A contributor wants to prevent accidental large exports. An operator
running an export can still ask for 50 rows. The command used to accept
51 too. It now rejects larger requests before writing a file. Rejecting
them explicitly lets the operator correct the request. Zero remains
invalid. Design and product canon do not apply to this example because
it changes only an administrative command.

Try this stand-in for the proposed command in an empty temporary
directory. Use a fresh directory for each row. The sample has 51 lines.

```sh
export_pages() {
  [ "$1" -ge 1 ] && [ "$1" -le 50 ] || return 1
  head -n "$1" sample > result
}
awk 'BEGIN { for (i=1; i<=51; i++) print i }' > sample
```

| Condition    | Test or steps                             | Expected        | Observed        | Remaining gap |
| ------------ | ----------------------------------------- | --------------- | --------------- | ------------- |
| At the limit | `export_pages 50 && wc -l < result`       | 50 rows         | 50 rows         | None          |
| Above it     | `export_pages 51` then `test ! -e result` | Exit 1, no file | Exit 1, no file | None          |
| Zero         | `export_pages 0` then `test ! -e result`  | Exit 1, no file | Exit 1, no file | None          |

This example is illustrative. Use actual commands, fixtures and results
from your change. Reviewers repeat the checks and ask for corrections
when results are missing or contradict the diff. Have a reviewer recheck
the published description after edits. CI does not verify the PR body.

Use [README maintenance](../docs/readme-maintenance.md) to identify affected
guides and update them in the same PR. The structural gate runs in CI; the
reviewer reads the diff against the READMEs that describe the changed behavior.

- Fork the repository, branch from `main`, run `pnpm check` and open a
  pull request against `main`. Link the public issue and describe how
  you tested the change.
- CI checks formatting, lint, types, the build and tests. A maintainer
  may need to approve a fork's workflow run.
- Claude review skips forks. After a human review, a maintainer can
  carry the commits onto a branch in this repository, preserving
  authorship and sign-offs, and link both pull requests.
- An eligible branch can merge automatically after Claude approves its
  current revision and required checks pass. Maintainers can add
  `do-not-merge` when opening the pull request to hold it.
- The rationale behind tooling and architecture choices lives in
  `docs/decisions/`. Add an ADR when you make a non-trivial decision.
