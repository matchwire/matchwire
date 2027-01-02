# Work in Codex

Use this guide together with `agent-runtime` when you run in Codex.

## Children

Use Codex's own subagents. Do not start a child agent as a separate task of the
user, because the user would have to manage it. Give each child agent the real
address of its parent. Use the returned IDs for messages, follow-ups and
status. Wait in the active turn for the child agents and for the agents that
they started.

After an interruption, check the status and resume the same child agent if
possible. Do not replace one only because it is silent. It may still be
working.

## Goals

A goal keeps a run going across turns. Use an existing goal if it matches.
Keep the scope and the completion condition that the user set.

Keep the current invocation when Codex shortens the conversation, with every
change that the user made to the request. Stay within the original objective.
If a change needs a different goal, first explain the commands for goals to
the user. The objective of a goal cannot be edited, so do not claim that you
edited it.

Keep the goal open while a pull request (PR) or a record that you own is not
settled. A missing approval, an unavailable service or a spent budget is not
success. For blocked or paused work, use the states that Codex documents.

## Waits and lost watches

Run a long command as a process and collect its result with waits that have a
time limit. The exit of a process does not start a new turn, and a goal does
not tell you about changes to a PR. Collect the results of watches while your
turn is active. If you lose a watch, read the PR again and start a new one,
unless `agent-runtime` §When GitHub refuses more requests applies.

Do not use repeated checks to wait for an event, because most of them find
nothing new. Do not use a detached `sleep` either, because its end cannot start
a turn.

- In an unattended run, wait inside the turn, also for an outage or for
  GitHub's limit. Send progress and answers within the turn. Save questions
  for the close, even if you would otherwise end the turn with a question.
- With neither a goal nor an unattended run, a person must attend the run.
  Before you end a turn that is waiting, say so and explain that `/goal` would
  let the run continue without them.

On a stop, cancel the watches and automations that you own and ignore wake
messages that still arrive. If you cannot pause or clear the goal, tell the
user to use `/goal pause` or `/goal clear`.
