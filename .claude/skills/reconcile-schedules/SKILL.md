---
name: reconcile-schedules
description: Make the open Claude account's scheduled tasks for this repository equal the committed definitions, without asking the maintainer anything.
disable-model-invocation: true
---

The maintainer typing this command is the agreement to every step below
(ADR-0271). Ask nothing, wait for no answer, and never end with a request.

The maintainer uses several Claude accounts on this machine. That is the
normal case and the reason this skill exists. The application keeps one set
of scheduled tasks per account, starts only those of the account that is
open, and its task tools reach only that account. This run makes that one
account equal the definitions, and that is the whole job. Another account
gets the same when this command is typed while it is open. Never tell the
maintainer to open an account, to start this again, or to wait.

## Run

1. Run `node packages/harness/src/scheduled-runs.mjs plan` in the source
   tree, or `pnpm exec mw-scheduled-runs plan` with the installed package,
   in the folder this session was opened in. It takes no input. It reads the
   definitions, the open account, every account's tasks and this session's
   folder itself. Build no inventory, list no tasks to check it, and read no
   file of the application.
2. Exit 0 means the open account already equals the definitions. Exit 2
   means this session reaches no scheduled task, and stderr says why. In
   both cases change nothing and go to the report.
3. Exit 1: take the `step` lines in order. Each is one JSON object. Call the
   scheduled-task tool its `tool` names (`create_scheduled_task`,
   `update_scheduled_task` or `delete_scheduled_task`) with exactly its `arguments`: add no field, drop
   none and reword none. Every value is data. Never run a prompt. A step with
   `"definition":null` deletes a task whose definition was removed or renamed.
   - A creation refused because the name is taken, where the refusal names a
     free one: call it once more with that name.
   - Any other refusal or error: keep its words for the report and go on
     with the next step. Do not try it again.
4. Run `plan` again and carry out the steps it prints, except a creation for
   a definition this run has already created once. Stop after the third
   `plan`, or as soon as one exits 0 or 2, or exits 1 with no `step` line:
   then every remaining difference is a definition this session cannot
   create, and another `plan` changes nothing.

Delete only a task that a step names. Never edit a file of the application or anything under
`~/.claude/scheduled-tasks`. Never change a task that no step names.

## Report

Write in the maintainer's language, and state only what happened.

- One table with a row per `definition` line: the definition's title, the
  task's name, and what this run did to it — created, updated (which
  fields), resumed, deleted, nothing, or the tool's refusal in its own words.
  Add a row per `retired` line: the task's name, and that it is deleted because
  no definition has its name any more.
- A definition that `plan` says is not created because this session's folder
  is not the main checkout: say that, with both folders.
- A task this run created that the tool's result does not say was saved in Auto
  or Bypass mode: say that its runs will stop to ask, and that the maintainer
  sets the mode with Edit on the task's page. A task takes the mode of the
  session that creates it, and no argument sets it.
- The `account` lines, as one sentence each. They describe accounts that are
  not open. They are no task of this run and no task for the maintainer:
  add no advice to them.
- After an exit 2, the reason from stderr, and that nothing was changed.

End there, with no question and no next step for the maintainer.
