# 0211 — A harness guard denies on a typed tool parameter, never on a shell command string — a parser buys precision but not recall, so a piped write stays a prose rule with declared residue

Status: Accepted (2026-09-01)

## Context

A `PreToolUse` guard denies a tool call before it runs and hands the model a
reason to retry with. The guards this repository ships each read one **typed
parameter** of the tool they are keyed on: a boolean that says a child was
asked for in the background, a recipient name drawn from a closed set. The
condition is decidable by looking at the value, and the depth signal beside it
(`agent_id` / `agent_type`, present only inside a subagent) is equally typed.

A different guard was proposed for a different failure: a write piped into a
filter returns the filter's status, so a refused `git commit` reads as a
success and the model believes a commit that does not exist. Reading that
condition means reading `tool_input.command` — a free-form string in a shell
grammar — and deciding which command in it writes, and whether its status
survives to the end of the line.

Three measurements decide the question.

**Precision.** The narrowest useful spelling — a write verb whose segment
carries a pipe — refused **four of four** harmless commands drawn from this
repository's own traffic. Three of them carry a pipe character inside a quoted
argument, which shell quoting makes ordinary here: of five hundred consecutive
commit messages, 3.6 per cent contain one, and the same window slid back over
the preceding fifteen hundred commits reads between 4.8 and 6.2 — the recent
figure is the low one. The fourth is the sharpest:
the command that greps the runbook paragraph stating the rule is refused by the
guard enforcing it, because the paragraph quotes the offending pipeline whole.

**Recall.** Five of the ten are commands the guard exists to refuse — two
piping a write into a filter, three reaching a write through an indirection.
It caught three and **missed two**: a task-runner recipe and a package script.
A tokenizer fixes all four false positives and neither miss. A write reached
through `sh -c`, `eval`, `xargs`, a task-runner recipe, or a package script is
a write the guard cannot see, because _which command writes_ is a semantic
question about a program the guard is not running. Precision is buyable at the
price ADR-0190 names — declare the parser. Recall is not buyable at any price.

**Where confidence lands.** A guard whose recall has no floor and whose green
is read as coverage is the instrument state this repository already treats as
the dangerous one: a check that confirms the hypothesis it is too blind to
test. The prose rule it would sit on top of covers every runtime and every
spelling; the guard would cover one spelling in one shell and be read as
covering the class.

**What a second incident measured, and what it did not.** On 2026-09-01 the
orchestrator of this repository's own loop ran, on a Gate 2 push:

```sh
git push --force-with-lease origin <branch> 2>&1 | tail -5; RC=${PIPESTATUS[0]}; echo "PUSH_EXIT=$RC"
```

`PUSH_EXIT=` came back **empty**. `${PIPESTATUS[0]}` is the bash spelling of a
shell-dependent array; this machine's zsh names it `pipestatus` and indexes
from 1, so the expansion is empty and the verdict is unreadable. The push had
in fact succeeded, confirmed afterwards by reading the remote ref directly.

Three things follow, and only the first two are in this record's favour.

The verb is `git push` — the write the first incident did not name and the one
the prose carries as declared residue. And the shape is a sibling rather than a
repeat: the pipe did not swallow a refusal into a false green, it made the
verdict **unreadable**, and the idiom written to restore it does not exist in
this shell. The author believed the status had been restored.

The third fact is the one that constrains what may be concluded. The procedure
had named this exact trap since 2026-08-15 — the shell, the array and its
indexing, the symptom (an empty expansion, so the following `exit` degrades to
a bare `exit`: a fake zero), and a flat prohibition on appending `| tail` to a
line whose status is about to be read. Seventeen days of canon, and the one
command violated both halves at once. So this incident is **not** a measurement
of coverage. Prose covered this spelling twice, by name, and the binding
constraint was reading rather than reach — which is evidence against adding
coverage of any kind, prose or guard, as the response.

Honesty about the other direction: a regex over write verbs would have denied
that exact line. The trade is unchanged by it, because the same regex refuses
four of four harmless commands from this repository's own traffic, one of them
the command that reads the paragraph stating the rule.

The runtime question is separate and its usual answer is stale. The absence of
`PreToolUse` from the projected Codex configuration is a **choice about the
guards' subject**, not a capability gap: the Codex runtime implements the event
with the same input keys (`tool_name`, `tool_input`, `agent_id`, `agent_type`)
and the same `permissionDecision` / `permissionDecisionReason` contract. What
makes the existing guards Claude-only is that each patches Claude's own
**dispatch** semantics — how a child is launched, how a message is routed, what
backgrounding means — which is what ADR-0053 says and what the projector's
event allowlist enforces.

## Decision

**A harness guard's deny condition reads a typed tool parameter. It does not
read a command string.**

Three things follow.

1. **The piped-write rule stays prose, and its uncovered spellings stay
   declared residue.** The rule lives with the exit-status discipline in the
   unit procedure, which every runtime receives through the generated views; it
   names the write seat and quotes the measured pipeline. What it does not
   mechanically cover — every write verb it does not name — is stated there as
   residue rather than closed by a guard.

2. **A guard family is bounded by the dispatch semantics it patches, not by
   which runtimes could run it.** A guard that patches one runtime's dispatch
   stays on that runtime. A guard whose subject is a fact of the shell — true
   in every runtime and in a human's terminal — does not become correct by
   being projected; it becomes a rule enforced in some sessions and not others,
   which is a worse account of the rule than prose that reaches all of them.

3. **The bound is enforced by an assertion, widened here to its whole
   subject.** The `PreToolUse` registration is pinned by identity, so a new
   guard cannot be added quietly — it turns that assertion red, and this record
   is what the author of that edit reads. The pin used to hold the matcher
   column alone, which a fourth guard did not need to touch: it could ride the
   `Bash` entry's `hooks` array and leave every matcher where it was. It now
   covers the registration entry by entry and hook by hook, so a guard
   appended under an existing matcher is exactly as visible as a new matcher.

**Reopening condition.** The obvious condition — a second measured incident of
the same class — is deliberately **not** the one written here, and the reason
is that it already fired. The 2026-09-01 incident above is that second
incident, it was on the table when this was decided, and it moved nothing. A
condition that fires without changing the answer was never the condition; it
was a count standing in for a measurement.

What is missing is a **denominator**. Both incidents are self-reports by the
actor that made the error. Nothing counts the piped writes that ran and were
fine, and nothing counts the ones that went wrong and were never noticed — and
the second kind is exactly the failure this is about, being invisible by
construction. Two anecdotes cannot cross a threshold that has no scale, and a
tenth would not either.

So this reopens on either of two things, neither of which is a tally.

- **A denominator exists.** The instrument that produces one is the deferred
  alternative itself: the refusing seat records its refusal, or its unreadable
  verdict, where a pipe cannot swallow it, and the session-end gate reads that
  record. Built for the count rather than for the denial, it needs no leave
  from this record — it reads a status the shell already produced and denies
  nothing. If the number it returns then justifies refusing the write, the
  instrument is already the mechanism, and this decision is re-argued against
  data instead of against incidents.
- **An incident lands where prose cannot reach** — an actor that never loads
  the procedure: another runtime's session, a human at a terminal. That would
  be evidence about coverage, which is the question this record actually
  answers. Neither incident so far is of that kind; both had the rule in front
  of them.

## Alternatives considered

- **Ship the guard with a regex.** Rejected on the precision measurement: four
  of four harmless commands refused, including the command that reads the rule.
  ADR-0190 already ruled that a hand-written reader for a formal language does
  not converge; a refusal list over shell grows the same way, and each entry is
  a command the model may no longer run.

- **Ship the guard with a shell parser**, paying ADR-0190's declared-dependency
  price. Rejected on recall: the parser fixes every false positive and no miss.
  The remaining hole is semantic, so the guard would buy accuracy about the
  spellings it sees while staying blind to the ones that matter, and its green
  would be read as coverage of the class.

- **Project the guard to every runtime that supports the event.** Rejected with
  the guard itself, not before it — the runtime objection usually raised against
  it does not hold, and saying so is part of this record. Projecting a
  shell-subject guard would also demand the same enforcement from runtimes that
  have no hook events at all, which no projection reaches.

- **Widen the scope to every write verb** (`git push`, `gh pr create`,
  `gh pr merge`). Rejected as evidence rather than as an option: the first
  incident was `git commit` and the second was `git push`, so any enumerated
  scope is one incident behind. A scope that grows per incident is the
  non-convergence ADR-0190 describes, arriving through the vocabulary instead
  of through the grammar.

- **Refuse the write at the seat that already refuses it** — a refusal record
  the pipe cannot swallow, read by the session-end gate. Not rejected;
  deferred, and named above as the instrument the reopening condition wants.
  It is a larger mechanism than the one being declined, and what it is short
  of is not incidents — it is anyone who wants the number badly enough to
  build the thing that counts it.

## Consequences

The piped-write hole stays open for every write the prose does not name, and
this is stated rather than closed. The failure it protects against is quiet by
nature — a commit that never reached the branch is invisible until the push — so the cost
of being wrong here is a diagnosis that starts from "why is this change not on
the branch", and the reopening condition exists because that cost is real.

The second incident says something further about what prose buys, and it is not
flattering. Naming a trap precisely, in the canonical procedure, seventeen days
in advance, did not stop the author who had read that procedure from walking
into it twice in one line. Prose reaches every runtime and every spelling, which
is why it is what ships here; it does not follow that reaching is the same as
holding, and this record does not claim it.

Adding any `PreToolUse` guard remains a visible edit to a pinned assertion, and
the criterion that edit must satisfy is the typed-parameter rule above. A guard
that can only express its condition by reading a command string is refused by
this record, whatever the tool. When the hook input lacks a signal the condition
needs — which runtime spawned the hook, say — a guard may also compare a
harness-set enumeration from its own environment by equality, never by parsing,
and it stays fail-closed on every value it has not measured.

A second fact of the shell is kept as prose in the same procedure, for the
same reason. On 2026-12-20 two units waited for a background process with a
loop over `pgrep -f <name>`, and the wait did not end after the process had
exited. `pgrep -f` matches the whole command line of every process, so it also
matches a shell that names the process while it waits. On Linux (`procps-ng`
4.0.4) `pgrep` excludes only itself, and a single loop matches its own parent
shell. On macOS `pgrep` also excludes its ancestors, so a single loop ends, but
two loops for the same process match each other and neither ends. The unit
procedure therefore says to wait on the exit status or the PID. A guard would
have to read the command string to see the loop, which the decision above
refuses.

The guard on a child's background `Bash` call has a declared residue of the
same kind. On 2026-12-28 a build child could not pass step 1 of `verify`: the
step said to run `just dev`, which never returns, the rule for children said to
run every command in the foreground, and the guard's message said the same. A
child now starts a server that never ends detached, with the shell's `&` inside
a foreground call. The guard reads only `run_in_background` and does not see
that spelling. The same spelling would hide a check, a test or a build, whose
end no notice reports to a child, so `agent-runtime` and the guard's message
forbid it in words. Measured on 2026-12-28 (UTC) in a linked worktree: the start
returned at once, a `kill` of the saved PID of `just dev` ended every process
it had started, and a `kill` of the three listening PIDs alone left the
watcher and its four parents running.

Nothing about the projection changes, but its stated reason does: the allowlist
that keeps `PreToolUse` off the projected Codex configuration is justified by
the guards' subject, not by the other runtime's capabilities, and a future
reader who checks the capability will find it present.
