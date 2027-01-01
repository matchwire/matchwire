---
name: spec
description: Draft a spec for one issue without implementing it.
argument-hint: <issue URL or number>
disable-model-invocation: false
---

First apply `LOOP.md` §Issue intake through the target checkout's `AGENTS.md`
index. If you cannot follow that link, report why and stop.

If the target's `AGENTS.md`
selects an external plan policy, follow it for setup, template,
destination, scan and approval. Otherwise use `specs/<number>-<slug>.md`
and the target's `specs/_template.md`.

Read the issue, the relevant code and the spec policy that the target's
`AGENTS.md` names. Apply its threshold for writing a spec. If the change needs
none, say why and stop. Write only the spec. In Claude Code, enter plan mode
for drafting.

Use the applicable variant of the selected template. Link the
issue, fill every required section and follow the guidance it references.
State which requirements apply, including those from each applicable canon.
Keep required declarations even when they do not apply and explain each
exception. Name an owner for every open question.

- For an ordinary change, cover failure cases and name a verifier for each
  acceptance criterion. For each environment in scope, record the
  target, expected impact and verification, even if no impact is expected.
- For a criterion that only a later event can show, such as a scheduled run
  or the next release, write how the merge owner starts the event after merge
  and reads it, for example by dispatching the scheduled workflow on `main`.
  When nothing can start it, name the criterion as a check that leaves the
  unit: the merge owner files a check issue that says what to read and where,
  sets its Start date to the first day to look (`agent-runtime`),
  whatever state the run files in, relates it to the unit and records the unit
  done. A later issue depends on the check issue only when it needs the
  check's result (ADR-0239).
- For research only, map each issue criterion to the method and deliverable
  that answer it. Apply the template's research exceptions.
