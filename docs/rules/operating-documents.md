# Operating documents and rule files

Use this guide when you edit `AGENTS.md`, `LOOP.md`, a skill under
`harness/.apm/skills/` or a rule in `docs/rules/`.

## Find the file to edit

Start with [Document kinds](../README.md#document-kinds) for a new rule.
For an existing instruction, change the file that owns the decision.
Link to it from other documents so readers have one rule to follow (ADR-0212).

| What are you changing?                                                                                | Where to edit                                                  |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Branches, commits, PRs, stacks or merges                                                              | `ship-issue`                                                   |
| How to check an issue's assumptions, claim it, size the change, judge the result or report completion | `unit`                                                         |
| How the loop selects and assigns work, handles approvals or recovers                                  | `loop-issues/references/LOOP.md`                               |
| How an issue's state, claim, blockers and author are read or changed                                  | `loop-issues/references/ISSUES.md`                             |
| How a runtime continues, waits, contacts a child or checks a connection                               | `agent-runtime`                                                |
| When and how to ask the maintainer for a decision                                                     | `agent-runtime`, shared by `LOOP.md`, `loop-issues` and `unit` |
| A convention for the entire repository                                                                | `AGENTS.md`                                                    |
| A rule specific to one path or task                                                                   | Its file under `docs/rules/`                                   |

For example, edit `harness/.apm/skills/ship-issue/SKILL.md` to change how
to open a PR. In a prompt assigning that task to a child, name the procedure
and supply the facts for this assignment. Leave the steps in the skill.

## Write the instruction

Start with what the reader must do. Give at most one clause of explanation.
When the action depends on a condition, state the condition next to the
action. A short example can show which choice applies.

- Make the rule usable on its own. Spell out any term that a reader would
  otherwise have to look up in an ADR.
- End the rule with at most one reference to the ADR or issue that holds
  its evidence. Write the action in full instead of telling readers to
  follow an ADR. Omit the reference if the check already explains how to
  fix the error.
- Leave out reminders to double-check work the model already performs.
  They add cost without improving the result.
- Reserve bold, capitals and phrases such as “never assume” for the words
  that set a limit. Refer to a child's procedure by name instead of
  repeating instructions that the child already reads.

## Keep the evidence with the decision

When an incident leads to a rule, include the rule and its supporting ADR
in the same PR. Use one sentence in the ADR to explain what failed. If
the rule includes a number, record the measurements that justified it.

Keep incident details such as dates, durations, counts, PR numbers and
measured transcripts in the ADR or the issue. Leave the rest of the
investigation in the spec and Git history (ADR-0212).

## Make room without losing meaning

Keep each file below its limit. Never raise a limit (ADR-0212).

| File                                                                                                     |  Limit in bytes | Check                                        |
| -------------------------------------------------------------------------------------------------------- | --------------: | -------------------------------------------- |
| `AGENTS.md`                                                                                              |          24,576 | `pnpm agents:check`                          |
| Source and installed `LOOP.md` and `ISSUES.md`, each `harness/.apm/skills/*/SKILL.md` and each rule file | 16,384 per file | `packages/harness/src/harness-pins.test.mjs` |

If a clearer sentence needs more space, move evidence and history from
that file into the ADR it cites. Keep the rule in a document that can
hold rules. At the limit, split a rule file by task or path. Retiring a
rule is another option.

Keep `that`, `which` and particles. Avoid chains of nouns and invented
abbreviations. If the clearer wording still will not fit, report the
unfinished edit and leave the limit in place.
