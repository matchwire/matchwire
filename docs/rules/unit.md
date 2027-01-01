# Local rules for `unit`

Use these choices in the steps of `unit`.

- For core plans follow [Where does the plan live?](../spec-driven-development.md#where-does-the-plan-live).
  Probe the open PRs of this repository. For work planned in EE, probe EE's too.
- Create the worktree with
  `node packages/harness/src/worktree-create.mjs <number>-<slug> <branch> --owned <record>`.
  The claim prints
  the branch and the record
  ([Claim a unit](../../harness/.apm/skills/ship-issue/references/ISSUES.md#claim-a-unit)).
- Use `verify` step 1 to identify any additional checkout that the app
  needs. In an EE worktree that needs the app, run `just core-checkout`
  to prepare it. Skip app setup for research.
- For work planned in EE, check the draft's scan there.
- Apply the canon and design rules in `AGENTS.md` §Conventions.
  Run `verify` for user-visible behaviour. For prompt or agent output,
  convert the acceptance criteria into `@matchwire/evals` golden cases.
- After a verified repair, use `compound-learning` with the held context.
  Retain the material identity in the current operation. As a build
  child with a driver, run nothing: return the context in your report as
  `compound-learning` step 1 says.
