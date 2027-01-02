---
name: agent-runtime
description: How to work with child agents, wait, resume, check a connection, ask the maintainer and recover a write to GitHub Issues in Claude Code or Codex.
disable-model-invocation: false
---

# Keep a workflow running

Use this guide when you give work to a child agent, wait for something, ask
the maintainer or change an issue. The skill that sent you here decides the
scope, the approvals and when to stop. This guide does not change them. Choose
tools by the behaviour that their documentation describes.

Only the driver watches pull requests (PRs), because only the driver stays
until the merge. A child agent finishes the work that it was given and returns
the result to the driver.

## Words used in this document

- **Runtime.** The program that runs you: Claude Code or Codex.
- **Driver.** The agent at the top level of a run. It takes an issue from
  start to merge and gives the draft and the build to child agents.
- **Hold.** To keep a draft, the written plan for an issue, from being built
  until the maintainer decides.
- **Unattended run.** A run during which the maintainer is away.
  `ship-issue/references/DELIVERY.md` §Gate 1 says which runs are unattended.
- **Continuation context.** What your runtime carries from one turn of this
  run to the next, even after it shortens the conversation.
- **Watch.** A running process of the PR watcher that `DELIVERY.md` tells you
  to start. It exits when its PR needs an action, is merged or is closed, and
  when the watch itself fails or reaches its time limit.

## Check a connection before using it

Before you rely on a service, read something from it with its own tool. A
server can be configured and still give you no tool to call. Do not treat a
failed read as an empty result. If `gh` cannot read the issues, there may
still be issues to work on.

If a tool is missing or the read fails:

1. Find the cause with the discovery and diagnostics that the runtime
   documents. The tool may not be loaded, or the cause may be the login, a
   permission, the network or the service. If the evidence does not settle it,
   report the cause as unknown.
2. Try a repair that the runtime supports for that cause and that you are
   already allowed to make. Do not bypass a request for consent, undo a consent
   that the user gave or refused, or change unrelated settings, logins or data
   of the client. These are for the user to decide. Do not switch to a browser
   only because a tool is missing. The tool may only need to be loaded.
3. Look for the tool again if necessary. Before you resume the interrupted
   work as §Tracker writes says, read from the service successfully in this
   task. A message that the login succeeded does not prove that you can read.
4. If the repair fails, report the cause, what you tried and which action is
   still waiting. Continue only work that does not need the connection.

## Keep the state needed to resume

Keep these facts in the continuation context:

- **For the run.** The current invocation, each change that the user made to
  it, the issues that you hold and the issues that this run filed.
- **For each issue that you carry.** The key that was printed when you reserved
  the issue, how far the work is, the ID of the child agent, the worktree, the
  branch and each hold with its reason.

Never store a secret, there or anywhere else, because stored text is copied and
read again later.

Do not write instructions for the run or the owner of an issue in
`PROGRESS.md`. That file holds results, and a note about unfinished work would
still be there after the work has moved on.

When you resume, read the issues, branches and PRs again. Check the status of
each child agent before you send its assignment again. The status of the issue
does not show whether a child agent started, and two of them would do the same
work.

## Delegate and wait

Give each child agent that builds its own worktree. Give each one that judges
a fresh context. Send the name of the procedure and the facts of this
assignment. Let the child agent choose how to implement it.

Do not save, apply or delete an edit with `git stash` in a worktree. All
worktrees of a repository share one list of stashes, so you and another agent
can apply or delete each other's edits. To set an edit aside, save it outside
the worktree with `git diff --binary HEAD > <file>`, and copy any untracked
file there too. `git apply <file>` at the root of the worktree brings the edit
back. Say so in each assignment.

- **Model.** A child agent inherits your model. Keep to the maintainer's
  choice of Astra or higher, or Opus or higher.
- **Number of issues.** Child agents that work on one issue may run together
  if their work is independent. Carry one issue at a time unless the skill
  that the maintainer started allows more. Only the maintainer starts another
  run beside yours. The maintainer decides how much work runs at once.
- **Waits.** Say what you are waiting for and what will resume the work. If
  only you can end a wait, give the wait itself a limit, as `DELIVERY.md`
  §Liveness says. Without a limit, nobody notices that it never ends.
- **No periodic timer.** Do not wake yourself at intervals to check whether
  something has changed. Each time you wake, the whole conversation is read
  again, and most of the time nothing would be new. The only exception is an
  interval that the invocation asks for.
- **Stops.** Obey a pause or a stop, and wait where a person must approve. On
  a stop, cancel the waits of this run and do not start them again. A wait
  that is left over would resume work that the maintainer ended.
- **Completion.** Before you report that the work is complete, account for
  every child agent and process. The exit of a watch tells you its result. If
  you lose track of one, follow the recovery steps of the skill that you are
  running.

### When work depends on an outside event

If neither you nor the maintainer can make progress until an event happens,
such as tomorrow's scheduled run, make the issue wait. Comment on the issue
what to read and where, and set its Start date to the day on which to check.
If you cannot name a day, leave the issue In Progress and list it when the run
closes. `ship-issue/references/ISSUES.md` §Read and change the state has the
commands.

Do not write this wait in `PROGRESS.md` or add the issue to the ones that you
hold. Later runs look for the wait on the issue, and a second record would
soon disagree with it.

## Asking the maintainer

Ask only for a decision that the maintainer alone can make, because every
question takes the maintainer's time. Decide the rest yourself and report your
choice. You decide:

- the means, the order and the timing of the work
- anything that you can find out by testing it
- anything that the instruction or the repository's records already answer,
  even when it involves secrets or policy
- whether to spend a small, limited amount to repair a broken experience
- whether to remove a feature that nobody uses

Do not remove a value as unused if a screen or a document promises it and no
code computes it. The missing computation is a bug to repair.

Apply the same test to a question from a child agent before you pass it on.

In an unattended run, nobody can answer until the run closes. Go on with other
work and ask at the close about what you hold.

### How do you ask?

Write the question for a person who saw none of the work. The maintainer
cannot see what a child agent reported to you. Explain the situation, the
decision, your recommendation, what each answer would change and every
identifier. Rewrite a question that a child agent wrote until it meets this
standard, and keep its evidence. Follow the guidance for prose in `AGENTS.md`.

- Send one decision per message and wait for the answer before you ask the
  next. With several decisions in one message, the maintainer cannot tell what
  is being decided. If a draft contains decisions that only the maintainer can
  make, ask about each one first. Then ask for approval of the draft as a
  decision of its own.
- At the close of an unattended run, ask for everything that you hold in one
  message. Otherwise each answer leads only to the next question.
- If you end with a one-line question, put the whole decision in that line.
  The maintainer must be able to answer it without the text above it.
- When the maintainer must perform an action, name only the next step and wait
  for a reply. Several steps in one message are hard to follow. In an
  unattended run, take the work up to that step and report the step at the
  close.

### Who can clear `needs-human`?

The label `needs-human` marks an issue that needs a decision from the
maintainer. Only the session that received the maintainer's own message may
record the answer and remove the label. A child agent must never do this,
because it hears about the answer only from the driver.

A comment on the issue does not prove that the maintainer answered, because
runs write comments under the maintainer's account. When only held drafts
remain, a request from the maintainer to continue approves the recommendation
of each one.

Record the exact words, the date and the decision on every issue that the
answer settles. Then remove the label from those issues so that a later
unattended run can proceed. If any part remains open or uncertain, keep the
label, ask about that part and quote any answer that is already recorded. If
the issue contains no question, the open decision is the approval of its
draft.

## When GitHub refuses more requests

When a watch prints `terminal error quota` and exits with code 4, stop reading
GitHub through that connection. GitHub refuses further requests until its
limit resets.

Stop every watch of yours that might share the limit. A different host or
repository does not prove that two connections have separate limits. A watch
may continue only if you know that its connection is independent. Do not use
the credentials to work out which connection is which or whether two share a
limit, because a secret must not enter the continuation context. Continue the
work that does not need the stopped connection.

Before you read GitHub again or start a watch, follow [Recover from the GitHub
limit](references/QUOTA.md). It says when to try again and in which order to
restart.

Before a merge, require a new, independent check of the approval on the current
state of the PR, even if the recovery succeeded or the PR passed before. The PR
may have changed while nobody watched it.

## Tracker writes

After your last write to an issue, read the result back with `gh`. The body of
an issue or a comment can add a relation to every issue that it names, so a
write can change more than its own text. Your report and a repair are writes
too. The issue is the record of the work, and your own notes are not.

### Before you write

Record the operation in the continuation context. If a reply is lost, this
record is how you find out what happened. Write down:

- a name for the operation, the IDs of the issues and the scope
- the state, assignee, parent and relations that you read, and what the read
  could not show
- the changes that you intend to make and what the report must refer to

Change only the fields that you intend to change, one write at a time, so that
you can tell which write had which effect. Keep every ID that comes back. Put
a phrase that you can search for in each new issue or comment. Keep track of
which writes succeeded, which have an unknown result and which never ran.

### If a reply goes missing

Do not repeat a write while its result is unknown. The first attempt may have
succeeded, and a second would create a duplicate. For example, if a request to
create an issue times out, search for its phrase before you create anything
else for that request. For a comment, read every available page of comments.
If you still cannot tell, do not create it again and do not say that it
succeeded.

When you resume, read the issues again and perform only the writes that you now
know did not take effect. Repeating a confirmed write could undo a later change
by someone else.

### Check the result

Read back the fields that you changed and the relations that must exist. If
one issue does not show a relation, read the issue at the other end. Say in
your report what a read cannot show:

- It can leave out relations without saying so, so there may be more than you
  saw.
- It does not say who added a relation or whether more pages exist.
- Reading `updatedAt` again does not stop someone else from writing at the
  same time.

### What can you repair?

Read again before you repair anything. Change only an individual effect that
you can prove came from this operation. Leave every other change as it is,
because someone may have intended it. You need no new approval to repair a
separate test issue or an operation that only you own.

On a shared issue, a difference between two reads, timestamps that lie close
together or a commit that claims the build do not prove who added a relation.
Do not restore an old copy of the issue or replace its whole set of relations.
That would delete other people's changes.

Leave the matter open if a read is missing, a reply is unknown, the two ends
disagree or a difference is not yours. Record the target, the expected
operation, the IDs and replies, the owner and the next read or remaining step.
Until this is settled, do not select the affected issues or call them
complete. Continue independent work. Ask for a decision only if someone must
say which relation was intended.

## In Claude Code

### Children

Start child agents with the Agent tool. The driver starts them in the
background. A child agent must not, because only the driver is told when
background work ends and the child agent would wait forever. A child agent sets
`run_in_background: false` for its own children. In the desktop app a child
agent's tool has no such parameter and always runs them in the foreground. The
hook `guard-agent-background` refuses other calls.

For the same reason, a child agent runs Bash commands in the foreground and
waits for each result. The one exception is a server that never ends. Detach
it as `verify` step 1 shows. Never detach a check, a test or a build, because
you would not learn that it ended.

A child agent that cannot continue sends a message to `main`, which is the
driver, with the issue, the stage and what it needs. The driver passes new
facts to the child agent that they affect. It waits for the child agents to
end before it releases their worktrees.

### Waits and lost watches

The driver waits with Monitor or a background Bash command, and runs the PR
watcher the same way. The end of a child agent, a watch or a background
command wakes the session.

When you resume, check that every expected wait still exists. If one is lost,
read the PR or other source again and start the wait again, unless §When
GitHub refuses more requests applies. The output file of a task can be a
symbolic link, so resolve it before you inspect it.

Use ScheduleWakeup only for an interval that the invocation asks for and for
the one wait in [Recover from the GitHub limit](references/QUOTA.md). Run every
other wait as a process, because the end of a process wakes the session.
Include the invocation and the marker `[wakeup]`, which shows that the message
did not come from the maintainer. For a recovery, also include its number.

Send one push notification when you start to wait for an approval or for the
end of an outage. Send none after a stop, because nobody needs to act.

## In Codex

Before you start a child agent, a goal or a wait in Codex, read [Work in
Codex](references/CODEX.md).

A run in Codex ends when your turn ends, unless a goal or a scheduled wake-up
that the user authorized continues it. In an unattended run, keep the turn
open until the run closes or the maintainer stops it.

Create a goal only when the user asks for it, for example with
`/goal <objective>`. Starting a skill is not such a request, because it does
not say that you may go on without the user. Do not mark a goal complete or
blocked to stop it, because that would record a false result.
