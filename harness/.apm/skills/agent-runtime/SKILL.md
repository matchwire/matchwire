---
name: agent-runtime
description: Bind continuation, child agents, connections, asks to the maintainer and tracker write recovery to the current runtime.
disable-model-invocation: false
---

# Keep a workflow running

Use this guide when you delegate, wait, ask the maintainer or update a
tracker. The top-level driver owns the run and watches its PRs. Children
finish their assigned phase and hand the results back to the driver.

Check the connections you need, keep enough information to resume and
choose tools by their documented behavior. Preserve the workflow's scope,
approval gates and stopping condition (ADR-0053, ADR-0087).

## Check a connection before using it

Read from the service through its native tool. A configured MCP server
can still lack a callable tool. If `gh` cannot read the issues, you cannot
conclude that the backlog is empty.

If a tool is missing or the read fails:

1. Use the runtime's documented discovery and diagnostics. Distinguish
   missing tools from authentication, permission, network and service
   failures. If the evidence is inconclusive, report the cause as unknown.
2. Try supported recovery for the observed cause within your existing
   authorization. Preserve consent and unrelated client state. Missing
   tools alone do not justify switching to a browser.
3. Discover tools again if necessary. Confirm a native read in this task
   before resuming under §Tracker writes. A login or ready notice alone
   cannot confirm recovery.
4. If recovery fails, report the cause you observed, what you tried and
   which action is pending. Continue only independent work.

## Keep the state needed to resume

Use the runtime's continuation context. Never put run instructions or
ownership details in the result ledger.

- **Every run.** Keep the current invocation, explicit amendments, resolved
  seed scope, held issues from Gate 1 and keys of issues this run filed
  under `loop-issues` `--file-as`.
- **Parallel work.** Retain the facts for each unit specified in
  `loop-issues` §Parallel work.

On resume, read external state again. Reconcile child handles before
sending an assignment again. The issue's status alone cannot tell you
whether a child started.

## Delegate and wait

Give each builder its own worktree and each judge a fresh context. Send
the procedure and the facts of this assignment. Let the child choose
how to implement it.

Never use `git stash` in a worktree, because all worktrees of a repository
share one stash list. To set an edit aside, first save it outside the
worktree with `git diff --binary HEAD > <file>`, and copy any untracked
file there too. `git apply <file>` at the root of the worktree brings the
edit back. Say so in each assignment (ADR-0074).

- Children inherit the parent's model. Keep the maintainer's choice of
  Astra or higher, or Opus or higher.
- Independent children of one unit may run together. Use `loop-issues`
  `--parallel` to determine how many units may run at once. Beyond that,
  run loops side by side only when the maintainer starts another
  (ADR-0058).
- State what you are waiting for and what resumes the work. Bound a wait
  that only you can end within the wait itself. Never back it with a
  periodic timer (`LOOP.md` §Liveness).
- Respect pauses, stops and human gates. On stop, cancel this run's process
  waits and never restart them.
- Before declaring completion, account for every child and process.
  Read a watch's exit to learn the outcome. If you lose a handle, use
  the workflow's recovery procedure.

### When work depends on an outside event

If neither you nor the maintainer can make progress until an event such
as tomorrow's scheduled run, make the issue wait. Comment what to read
and where, and set its Start date to the day to check. `next` offers it on
that day. If no day can be named, leave it In Progress and list it at close
(`loop-issues/references/ISSUES.md` §Read and change the state).
Keep the wait out of the ledger and the held set.

## Asking the maintainer

Ask only for a decision that the maintainer alone can make. Decide the
rest yourself and report your choice. That covers the means, order and
timing of the work. It also covers anything you can find out by testing
it yourself and anything the instruction or the repository's records
already answer, even when it involves secrets or policy. Apply the same
test to a child's question before forwarding it (ADR-0079).

You may incur a small, bounded cost to repair a broken experience. You
may remove a feature nobody uses. Never remove as unused a value that a
screen or a document promises and no code computes. The missing computation
is a bug to repair (ADR-0079).

With `--autonomous`, the maintainer is away until the run closes. Go on
with other work and ask for what you hold at close.

### How do you ask?

Rewrite a child's brief until someone who saw none of the work can
understand it. Keep the evidence. Follow the guidance for prose in
`AGENTS.md`. Explain the situation, the decision, your recommendation
and what each answer would change. Explain each identifier.

- Send one decision per message. Wait for the answer before asking the
  next. Ask separately about each decision in a draft that only the
  maintainer can make. Then ask for approval of the draft as one decision.
  At the close of an `--autonomous` run, ask for everything held in one
  message instead.
- If you end with a one-line question, put the whole decision in that line.
- When the maintainer must perform an action, name only the next step
  and wait for a reply. With `--autonomous`, take the work up to that
  step and report it at close (`LOOP.md` step 7).

### Who can clear `needs-human`?

Only the session that received the maintainer's words may record the
answer. A child must never do this. Accept the maintainer's own message
in the session or the approval that `loop-issues` recognizes from
"continue". A tracker comment alone proves nothing because runs write
under the maintainer's account.

Record the exact words, date and decision on every issue they settle.
Then remove its `needs-human` label so a later autonomous run can proceed
(ADR-0239). If any part remains open or uncertain, keep the label and
ask about that part, quoting any record. If there is no written question,
the open decision is draft approval.

## GitHub quota recovery

Treat `terminal error quota` (exit 4) as a suspended connection. Do not
poll again (ADR-0087).

### Which watches must stop?

Keep the known connection identity, owned PRs and handles, representative,
observed timing and recovery generation in the existing continuation
context. Never infer identity from credentials. Never store a secret.

A host or repository alone cannot prove two connections are isolated.
If in doubt, suspend every watch you own that might share the quota.
A connection you know is independent can continue.

Stop and join affected handles before another read or restart. Calls in
flight may finish. Reconcile lost or unknown handles first.

### When can you try again?

Use the runtime's authorized wait. Probe once through the representative
at the reader's valid `retryAt`, the later of the applicable Retry-After
and reset times. Never try early or read `/rate_limit` separately.

- If timing is unknown, retain the condition for diagnosis or explicit
  recovery.
- Without wake support, keep recovery pending while someone attends it.
  Never add a timer, scheduler or periodic probe.
- Continue unrelated ready work. On stop, invalidate the generation and
  reject leftover or stale wakes.

### How do you restart?

1. Reconcile owned handles and any lost representative without new GitHub
   reads before probing.
2. After the representative succeeds, read native membership and head/base
   again. Validate ownership and generation again.
3. Start the representative's watch before the followers. Never restart
   while ownership is lost or a handle remains unknown.

A quota response during the probe or reconciliation updates the condition.
Join that handle and keep the other watches suspended. For any other failure,
keep the suspension for diagnosis.

Require fresh, independent admission before merge even after recovery or
a prior PASS. A process fixture can prove only local ordering. Record
whether the runtime stopped, joined and recovered separately from whether
an unattended wake arrived.

## Tracker writes

Keep the tracker as the authority for work. A body or comment can add
relations, so use native tools to read back the result after the last
write, including any report or repair (ADR-0053).

### Before you write

Keep an identity for the operation in the continuation context. Record
the target IDs and scope, observed state, assignee, parent and relations,
limits of the read, intended patches and references for the report.

Apply only explicit patches, one at a time. Retain returned IDs and a
marker you can find again for each creation or comment. Track which
writes succeeded, which have an unknown result and which never ran.

### If a reply goes missing

For example, if a request to create an issue times out, search for the
operation's marker before creating anything else for that request.
Use the same approach for comments and inspect every available comment
page. If you cannot resolve the outcome, never repeat the creation or
claim it succeeded.

Read again on resume. Perform only remaining work that you have not
confirmed. Never replay an acknowledged change.

### Check the result

Read back changed fields and required relations between known endpoints.
If one side lacks a relation, read the known opposite endpoint. A matching
subset does not prove that you saw every edge. An unseen edge can still
exist. Native reads can omit relations and provide neither provenance
nor pagination. Reading `updatedAt` again cannot prevent concurrent writes.
State these limits (ADR-0053).

### What can you repair?

Read again before repairing. Change only individual effects you can
prove belong to this operation. Preserve intended and unrelated changes.
You may recover an isolated fixture or an operation you exclusively own
without renewed approval.

On a shared issue, a before/after difference, nearby timestamps or a build
claim cannot prove who added a relation. Never restore an old snapshot or
replace the entire set of relations.

Keep missing reads, unknown replies, disagreement between endpoints and
unowned differences pending. Record the target, expected operation, IDs
and replies, owner and next read or unexecuted step. Hold selection or
completion only for affected issues. Continue independent work. Ask for
a decision only if someone must decide which relationship was intended.

## In Claude Code

### Children

Use the Agent tool for fresh children. The orchestrator dispatches in
the background. Children set `run_in_background: false` for their own
children where the Agent schema supports it. The desktop app omits this
parameter and runs them in the foreground (`guard-agent-background`).

Children run Bash commands in the foreground and wait for each result.
A server that never ends is the one exception: detach it as `verify`
step 1 shows. Never detach a check, a test or a build, because no notice
of its end reaches a child. Send stalls to `main` with the issue, stage
and need. The orchestrator relays new facts to the affected child and
joins children before releasing their worktrees.

### Waits and lost watches

At the top level use Monitor or background Bash for waits that wake the
session. Run the workflow's PR watcher under the same monitor. Use child
completions, watcher exits and background Bash completions as wake sources.
Never set a periodic timer. Each wake costs a full context read (ADR-0087).

On resume, check that expected monitors exist. If one is lost, read
external state again and restart the wait unless quota recovery applies.
Resolve task-output symlinks before inspection (ADR-0087).

Use ScheduleWakeup for `--interval` pacing and a single observed quota
recovery bound. Carry the invocation, generation and `[wakeup]` marker.
Replace a resolved seed with its URL in the invocation for the next wake.
Send one push notification when waiting on a gate or outage and none
after a stop.

## In Codex

### Children

Delegate to native subagents. Never create separate user-owned tasks for
them. Give children the real parent address. Use returned identifiers for
messages, follow-ups and status. Join children and their descendants in
the active turn. After interruption inspect status and resume the same
child when possible. Silence alone cannot justify replacing a child.

### Goals

Use an existing matching goal across turns. Create one only on an explicit
request such as `/goal <objective>`. Invoking a skill alone does not request
a goal. Keep the requested scope and completion condition (ADR-0058).

Retain the current normalized invocation through compaction. Update it
when the seed resolves or the user amends the request. Stay within the
original objective. If the amendment needs a different goal, explain
the native controls first. Never pretend to edit an immutable objective.

Keep the goal open while owned PRs or records remain unsettled. A human
gate, unavailable dependency or exhausted budget cannot count as success.
Follow the runtime's lifecycle for blocked or paused work.

### Waits and lost watches

Collect long commands through process handles and bounded waits. A shell
exit cannot start another turn. A goal keeps work going across turns
but does not deliver PR events. Collect watcher results while active.
If a handle is lost, read the PR again and restart its watch unless
quota recovery applies.

Never add periodic checks or replace missing continuation with a detached
`sleep`. Without a goal or authorized native wake, ending the turn ends
the run.

- With `--autonomous`, keep the turn open until step 7 or a maintainer
  stop. Collect all waits here, including outage and quota retries.
  Send progress and answers within the turn. Save questions for close,
  even if you would otherwise end the turn with a question.
- With neither a goal nor `--autonomous`, keep the run attended. Before ending
  a wait, report this limit and explain `/goal` for unattended continuation.

On stop, cancel owned watchers and automations. Ignore residual wakes.
If you cannot pause or clear the goal, tell the user to use `/goal pause`
or `/goal clear`. Never mark it complete or blocked to simulate a stop.
