# Working with AI on matchwire

You can use a coding assistant on a fork with the same tools as any
other contributor. Start with the [development setup](README.md).
Give the assistant the issue, a small example and the result you expect.
Keep personal data, credentials and private logs out of the example.

## Follow one change

Suppose a candidate saves a job and the hiring team receives an
application. A save should be private. Only expressing interest should
send an application.

1. Ask the assistant to compare **Save** and **Tell them you're interested** in
   [the product rules](../product-canon.md#3-end-to-end-journey).
   Ask which operation the web app and the MCP tool call.
2. Follow the [application path](codebase-journey.md) and check which
   action reached the database. A button label alone cannot tell you
   whether the wrong action was recorded.
3. Give the assistant a [test to reproduce the failure](testing.md).
   Check both cases. The team must see an actual application and must
   learn nothing about a private save.
4. Review the diff yourself. In the [PR](../../.github/CONTRIBUTING.md#pull-requests),
   report the commands and results another contributor can reproduce.

## Choose a skill

These procedures are for maintainers who have authorized an agent to
work on an issue. Some write to GitHub or change scheduled tasks.
Contributors working on a fork can skip them.

| Task                                          | Procedure                                                                                                                                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Check that an issue can direct an agent       | [Issue intake](../../harness/.apm/skills/ship-issue/references/DELIVERY.md#issue-intake) and [author checks](../../harness/.apm/skills/ship-issue/references/ISSUES.md#whose-words-can-direct-the-work) |
| Draft one plan                                | [spec](../../harness/.apm/skills/spec/SKILL.md) and [planning guide](../spec-driven-development.md)                                                                                                     |
| Record an architecture decision               | [add-adr](../../harness/.apm/skills/add-adr/SKILL.md)                                                                                                                                                   |
| Build the approved change                     | [unit](../../harness/.apm/skills/unit/SKILL.md)                                                                                                                                                         |
| Check the diff independently                  | [review](../../harness/.apm/skills/review/SKILL.md)                                                                                                                                                     |
| Exercise a change in the app                  | [verify](../../harness/.apm/skills/verify/SKILL.md)                                                                                                                                                     |
| Open and follow a PR                          | [ship-issue](../../harness/.apm/skills/ship-issue/SKILL.md) and [review checks](maintenance.md#check-a-review)                                                                                          |
| Resume after an interrupted write             | [agent-runtime](../../harness/.apm/skills/agent-runtime/SKILL.md)                                                                                                                                       |
| Investigate a quality report or failing build | [sweep-quality-issues](../../harness/.apm/skills/sweep-quality-issues/SKILL.md) or [repair-main-reds](../../harness/.apm/skills/repair-main-reds/SKILL.md)                                              |
| Review dependency updates                     | [Maintenance](maintenance.md#carry-renovate-pull-requests) and [apply-update-verdicts](../../harness/.apm/skills/apply-update-verdicts/SKILL.md)                                                        |
| Register or remove scheduled tasks            | [Schedule configuration](../rules/agent-harness.md#schedule-a-run) and [reconcile-schedules](../../harness/.apm/skills/reconcile-schedules/SKILL.md)                                                    |
| Record what a fix taught us                   | [compound-learning](../../harness/.apm/skills/compound-learning/SKILL.md)                                                                                                                               |

To edit a skill, change its [source](../../harness/.apm/skills/) and
[regenerate the installed copies](../rules/agent-harness.md#edit-a-skill-or-hook).
