# Operating documents and rule files

Use this guide when you edit `AGENTS.md`, a skill under
`harness/.apm/skills/` or a rule in `docs/rules/`.

## Find the file to edit

Start with [Document kinds](../README.md#document-kinds) for a new rule.
For an existing instruction, change the file that owns the decision.
Link to it from other documents so readers have one rule to follow.

| What are you changing?                                                                                | Where to edit                                       |
| ----------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Branches, commits, PRs, stacks or merges                                                              | `ship-issue`                                        |
| How to check an issue's assumptions, claim it, size the change, judge the result or report completion | `unit`                                              |
| How the driver claims and assigns one issue, handles approvals, merges or recovers                    | `ship-issue/references/DELIVERY.md`                 |
| How an issue's state, claim, blockers and author are read or changed                                  | `ship-issue/references/ISSUES.md`                   |
| How a runtime continues, waits, contacts a child or checks a connection                               | `agent-runtime`                                     |
| When and how to ask the maintainer for a decision                                                     | `agent-runtime`, shared by `DELIVERY.md` and `unit` |
| A convention for the entire repository                                                                | `AGENTS.md`                                         |
| A rule specific to one path or task                                                                   | Its file under `docs/rules/`                        |

For example, edit `harness/.apm/skills/ship-issue/SKILL.md` to change how
to open a PR. In a prompt assigning that task to a child, name the procedure
and supply the facts for this assignment. Leave the steps in the skill.

Do not put steps in `AGENTS.md` if only one task uses them. Every agent
reads `AGENTS.md` for every piece of work. If it holds the steps of one
task, agents that are doing unrelated work read those steps every time
too. Write the steps in the skill for that task or in a rule file. In
`AGENTS.md`, leave only one sentence of this kind: “Before this task,
read this document.”

## Write the instruction

Make each rule usable on its own. When an instruction applies only under
a condition, state the condition next to the instruction. A short example
can show which choice applies. Keep the instructions in the document that
the reader follows, even if a record under `docs/decisions/` explains the
reasons.

### State the rule in the first sentence

In the first sentence, say what the reader must do or must not do. Do
not give only the name of a command. A reader who does not know the
command cannot tell what is forbidden. Write the name of the command at
the step where the reader types it.

```text
Avoid: No `git push --force`.
Write: Do not rewrite the history of a branch that other people may be
       using.
```

Then say who does what, and when. Also say how to check that the step
worked and how to recover if it failed.

### Give the reason for a condition or a prohibition

When you write “only when” or “do not”, write the reason right beside
it. A reader who knows the reason can judge whether the rule applies to
the case that they face. Without a reason, the condition looks pointless
and readers stop following it. Write as much of the reason as the reader
needs. Two sentences are usually enough.

```text
Avoid: Bring `main` in with a merge. Do not rebase.
Write: Bring `main` in with a merge. A rebase rewrites the first commit
       of the branch. That commit is the record of who owns the branch,
       so it must not be rewritten.
```

### Explain this project's own words before you use them

Explain a word where it first appears if this project made it up or uses
it with an unusual meaning. The reader was not there when the word was
chosen, so they do not know what it means. They have no one to ask. If a
document has many such words, add a section named “Words used in this
document” at its start and explain them all there.

```text
Avoid: Hold the layer at the gate.
Write: When the plan is ready, wait for the maintainer to approve it.
       Do not merge the PR until the maintainer approves.
```

Do not put three or more nouns in a row. The reader cannot tell how the
nouns relate to each other. Do not use metaphors either. A metaphor says
only what a thing is like, and the reader has to imagine what it
actually is.

```text
Avoid: the branch claim record path
Write: the location of the file that records who claimed the branch
```

### Do not put an instruction in symbols or parentheses

Write every instruction in full sentences. Do not put part of an
instruction in an arrow, a symbol or parentheses. An arrow can mean
“after that”, “becomes” or “because of”, so the reader cannot tell which
meaning you intend. Readers take words in parentheses as an aside that
they may skip. Use parentheses only for something that the reader can
skip without harm, such as the explanation of an abbreviation.

```text
Avoid: Claim → draft → approval (maintainer only) → build.
Write: First claim the issue, then draft the plan. Only the maintainer
       can approve the plan. Start the build after the plan is approved.
```

### Do not write the number of a decision record

A decision record is a document that records why a rule was made.
Decision records are in `docs/decisions/`. Do not write the number of a
decision record in a document that gives instructions. The reason,
written in sentences beside the rule, is enough. The reader cannot do
anything with a number alone.

There is only one exception. When opening or editing a decision record
is one of the steps, write the name of the file in that step.

```text
Avoid: Under ADR-0212, keep each file below its limit.
Write: Keep each file below its limit. Do not raise a limit. If you
       raise it, the text that is loaded every time keeps growing.
```

### Leave out sentences that do not help

- Do not write reminders such as “check it again”. The AI has already
  checked, so the reminder adds work and does not improve the result.
- Use bold, capitals and strong words such as “absolutely” only for what
  you really mean to forbid. When every rule is emphasized, the reader
  cannot tell which ones matter.
- For work that you give to another agent, write only the name of its
  procedure. Do not copy the steps. When the original procedure changes,
  the copy stays out of date.

## Keep the evidence with the decision

Do not write dates, quotations of what people said or the history of
past problems in a document that gives instructions. Write them in the
decision record. The reader needs only the rule and the reason. When the
history of how the rule came about is mixed in, the rule and the reason
become hard to find.

When an incident leads to a rule, include the rule and its supporting ADR
in the same PR. Use one sentence in the ADR to explain what failed. If
the rule includes a number, record the measurements that justified it.

Keep incident details such as dates, durations, counts, PR numbers and
measured transcripts in the ADR or the issue. Leave the rest of the
investigation in the spec and Git history.

## Make room without losing meaning

Keep each file below its limit. Never raise a limit.

| File                                                                                                                                              |  Limit in bytes | Check                                        |
| ------------------------------------------------------------------------------------------------------------------------------------------------- | --------------: | -------------------------------------------- |
| `AGENTS.md`                                                                                                                                       |          24,576 | `pnpm agents:check`                          |
| Source and installed `DELIVERY.md`, `ISSUES.md`, `QUOTA.md`, `CODEX.md` and `REPLAY.md`, each `harness/.apm/skills/*/SKILL.md` and each rule file | 16,384 per file | `packages/harness/src/harness-pins.test.mjs` |

If a clearer sentence needs more space, move evidence and history from
that file into the corresponding ADR. Keep the rule in a document that can
hold rules. At the limit, split a rule file by task or path. Move the
part of a skill that only one task or one runtime needs into a file under
its `references/`, and add that file to the check. Retiring a rule is
another option.

Keep `that`, `which` and particles. Avoid chains of nouns and invented
abbreviations. If the clearer wording still will not fit, report the
unfinished edit and leave the limit in place.
