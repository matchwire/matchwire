# Local rules for `unit`

Use these choices in the steps of `unit`.

- Follow [the planning guide](../spec-driven-development.md#where-does-the-plan-live).
  Check this repository's open PRs for overlapping work. For an external
  assignment, check the other PRs and the plan scan the assignment requires.
- To work on a claimed issue, use the branch and record from
  [Claim a unit](../../harness/.apm/skills/ship-issue/references/ISSUES.md#claim-a-unit).
  Run `node packages/harness/src/worktree-create.mjs <number>-<slug> <branch> --owned <record>`.
- Use `verify` step 1 to select the checkout for the app. Skip app setup
  for research.
- Apply the canon and design rules in `AGENTS.md` §Conventions.
  Run `verify` for user-visible behaviour. For prompt or agent output,
  convert the acceptance criteria into `@matchwire/evals` golden cases.
- After a verified repair, use `compound-learning` with the held context.
  Retain the material identity in the current operation. As a build
  child with a driver, run nothing: return the context in your report as
  `compound-learning` step 1 says.
