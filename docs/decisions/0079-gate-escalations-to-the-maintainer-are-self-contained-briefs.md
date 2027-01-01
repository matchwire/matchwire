# 0079 — Gate escalations to the maintainer are self-contained briefs

Status: Accepted (2026-07-03)

## Context

The desktop loop (ADR-0058) dispatches drafting to a fresh subagent and pauses
at Gate 1 for the maintainer's spec approval. Two visibility facts shape that
pause across the drivers this harness targets (Claude Code, Gemini CLI, Codex):
a subagent's report is delivered to the orchestrator only — the maintainer
never sees it — and when the orchestrator asks through an interactive question
dialog, some tools display nothing else from that turn, so prose written
"above" the question silently disappears. On 2026-07-03 the draft
subagent returned a thorough DBOS-vs-DB-first analysis, but the maintainer
received a bare "approve DB-first?" dialog with none of it; it took four
re-asks — the orchestrator twice pointing at a comparison table the maintainer
could not see — before the evidence reached the question's own fields and the
gate could clear. `LOOP.md` said only "surface the draft to the maintainer and
pause", specifying nothing about _how_.

An `--autonomous` run skips the Gate 1 pause. The questions that a brief
would have carried were then answered by the run and surfaced nowhere: the
maintainer learned which issues were done, held and filed, but not what was
decided on their behalf. Pointing at the draft and asking "proceed as written,
yes/no" repeats the failure above, a bare pointer in place of the question.

A brief that reaches the maintainer unread fails in another way. The session
logs that remained on 2026-12-17 were read for asks to the maintainer:
43 logs from 2026-12-05 on, five of which ran the loop, all five on 2026-12-16
and all `--autonomous`. They hold 14 asks, nine for a judgement and five for
the maintainer's hands. Only two of the five runs hold a reply, so the counts
show the kinds of failure and not how often each happens.

- Of the nine asks for a judgement, eight were answered, and three of those
  without a question back.
- Three could not be understood from the ask alone. One read "do you approve
  questions 1 to 6 of the consolidation issue as recommended?", and the
  maintainer replied by asking what was being asked.
- One put eight questions of which one was the maintainer's to answer.
- Four asked what was not a question for the maintainer, among them how to
  proceed, once while the maintainer was present. The reply to that one was
  not to spend the maintainer's time on how to proceed.
- Of three drafts held while the maintainer was away, two had nothing to
  wait for. One was held for its `needs-human` label alone (ADR-0218). The
  other was held because its draft had filed the matter under "secret values",
  while the matter was a missing tool.
- One ask was a list of seven questions that the seed had written into the
  issue body before any research ran. The draft copied the list and the
  orchestrator shortened it to a table.
- Four of the five requests for the maintainer's hands put several steps in
  one message. One gave three screens and five commands at once and was asked
  back three times.

One of the three asks that were answered without a question back
had not been relayed as the draft wrote it: the orchestrator had picked the one question
that blocked approval out of the five that the draft returned, and had
rewritten it with its background.

## Decision

An ask to the maintainer stands alone, asks for one decision that only the
maintainer can make, and goes out one at a time. The rule's home is
`agent-runtime` §Asking the maintainer, which `DELIVERY.md` and `unit` both
read; `DELIVERY.md` Gate 1 and `unit` step 5 point to it.

- **The ask stands alone.** Whatever single surface the tool shows — a
  question dialog's own fields, or failing that the plain final text of the
  turn, which every driver displays — carries everything needed to decide: the
  situation, the one decision, the recommendation and what happens under each
  answer, with every identifier explained. It is written for a reader who saw
  none of the work, which is the rule `AGENTS.md` holds for prose that a
  person reads. A Gate 1 ask also carries the committed draft path (`specs/…`
  on the issue's branch, `feature/gh-<repositoryId>-<number>`). When the context does not fit a question dialog, the
  turn ends with a plain-text ask for a text reply.
- **The maintainer is asked only for what only the maintainer can decide.**
  The agent decides everything else, how to proceed included, and reports it
  as decided. This holds while the maintainer is present as well as in an
  autonomous run. The section lists the kinds that the maintainer has returned
  as the run's to decide: what the maintainer's instruction already decided,
  where it touches secrets or policy as well, and where it contradicts an ADR,
  which is the decision to rewrite that ADR; a choice of means, order or
  timing; a small bounded cost that repairs a broken experience; spending
  inside what is already paid for, such as the tokens of a measurement; and
  removing a feature that nobody uses. Between 2026-09-13 and 2026-12-12
  autonomous runs repeatedly held or asked on a choice of means, a small
  repair cost, an unused feature or an instruction that contradicted an ADR,
  and each time the maintainer answered that it was not a question for them.
  The maintainer asked us to respect decisions already made in the request
  and approved the guidance on reporting measurements at Gate 1 on 2026-12-17.
  A value that the product promises is not an unused feature. On 2026-12-26
  a cleanup run proposed to delete a figure in the company report that always
  read "not measurable", because no code counted it. The maintainer answered
  that the missing computation was the bug, so the section forbids removing
  as unused a value that a screen or a document promises and no code computes.
- **The draft writes the brief, and the orchestrator sifts and rewrites it.**
  The `unit` draft phase returns each decision that it took, with its options
  and the reason, so that the maintainer can overturn any one, and a brief
  only for a decision that only the maintainer can make. A `build` report
  lists the decisions taken while building the same way. The drafting subagent
  holds the full context, so it writes the brief. The orchestrator knows what
  the maintainer has already been told in the run, so it sifts the brief by
  the same test and rewrites it where it leans on work that the maintainer did
  not see. It keeps the brief's evidence: the rewrite is made from the written
  brief, with the brief's evidence carried into the ask, and not from the
  orchestrator's memory of the report.
- **One decision per message, and the next after its answer.** A one-line
  question that closes a message states the whole decision in that line, so
  that it can be answered without the text above it. Several Gate 1 questions
  that wait together in a `--parallel` run (ADR-0272) go out the same way,
  each naming its issue. The held decisions at the close of an autonomous run
  are the exception and go out in one message: asked one at a time, each
  answer after the close led to another turn that ended on the next question
  . The
  approval of a draft is one decision: a decision of the draft that only the
  maintainer can make is asked before it, in its own message, because on
  2026-12-16 an approval asked in one line together with six questions of
  the draft was asked back.
- **A request for the maintainer's hands names one step.** The agent names the
  step to do now and waits for the reply before naming the next. In an
  autonomous run the maintainer is away and no reply comes, so the run
  carries the work up to that step and reports the step at the close.
- **An autonomous run reports each decision so that it can be overturned.**
  `DELIVERY.md` Gate 1 has the run take each decision as the draft recommends and
  comment the decisions on the issue as decided. The issue comment is the
  durable seat: the orchestrator's chat does not survive iterations or
  compaction, and the ledger holds results only (ADR-0110). Every exit
  reports the issues done, deferred or held, and filed; an
  autonomous run adds one entry per decision — the question, the options, the
  choice and why. The held decisions are asked at the close, so that the ask
  is the turn's last action.

Gate 1 of `DELIVERY.md` calls such a run unattended and carries the rest. Only
the maintainer's own invocation or a scheduled task can start one. "The item"
below is that text.

- **It says that the maintainer is away.** The item tells the orchestrator
  that the maintainer is not watching the run in real time and cannot answer
  questions until it closes. Runs that had been handed the merge still
  labelled their PR `do-not-merge` and waited, and asked questions that the
  invocation already answered (September 2026, from the maintainer's own
  account; the public tree holds no record of the count). The sentence follows
  the provider's guide
  ([Prompting Claude Fable 5.1](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-fable-5-1),
  the section "Finish the whole task"; guide read 2026-12-13 and again
  2026-12-17): the model may stop to ask permission for a step that the request
  already covers, and the remedy is a first sentence saying that the user is
  not watching and cannot answer. The guide says that this sentence carries
  much of the effect and advises keeping it as written. Here its subject is
  the maintainer, because a child's user is the orchestrator, which does watch
  and does answer — a child still reports a stall to it. On 2026-12-17 the
  maintainer asked that the procedure say outright that the maintainer is
  absent under this flag, recalling that a provider's guide recommends it for
  a loop. The guide's sentence is the passage that was found, and it does not
  use the word. So the item states "the maintainer is away for the whole run"
  beside the guide's sentence, which stays as written; the item has every
  child dispatch carry that the maintainer is away until the run closes;
  that gate names the autonomous run as the one whose maintainer is
  away; and the section on asking says what follows for a reader who is about
  to ask or to hold. The item does not carry the guide's own list of moments
  to stop (destructive actions, scope changes): this harness's stop conditions
  are the item's own, below. The guide warns that the sentence can also reduce
  questions about an ambiguous request; the report of each decision is the
  answer to that, since the maintainer reads each choice at the close and can
  overturn it. Nothing counts whether waits became rarer: no record separates
  these failures from a legitimate hold or question, so the maintainer reads
  the held reasons and the decisions in the close report.
  The guide's sentence becomes a candidate for deletion when the guide for the
  model that runs the harness no longer describes stopping to ask permission;
  the reader is whoever re-reads the operating docs against a new model's
  guide (ADR-0212).
- **It names what an autonomous run holds.** A draft is held only when its
  issue carries the `needs-human` label (ADR-0239) or the draft needs a
  decision that the maintainer alone can make. The section says what that
  excludes: the means, order and timing of the work, anything the run can find
  out by testing it, and anything the instruction or the repository's records
  already answer. Every other draft goes to its build with each decision taken
  as the draft recommends. Until 2026-12-20 the rule listed three hold
  conditions and four kinds of delegated decision. Runs read a draft against
  the lists and held unknowns that a test would have settled, and each fix
  added an entry, so the maintainer replaced the lists with the one test
  . ADR-0218 records the hold that led to the three conditions.
- **It keeps the instruction whole.** An autonomous run does not leave out of
  a spec part of the work that the instruction asked for: on 2026-12-12 two
  drafts put part of their instruction out of scope, and the run closed with
  that part unstarted.

The sentences of these rules in the skills and in `DELIVERY.md` name the action
to take: "hold a draft only when", "decide the rest and report it as
decided". The maintainer asked for that on 2026-12-17, when the
summary of the draft listed what does not hold a draft: no instruction of
the "do not" kind goes into a skill. What a rule rejects, and why, is written
here. The provider's general guide gives the same advice for the format of a
response
([Prompting best practices](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices),
"Tell Claude what to do instead of what not to do"; read 2026-12-17). This
decision covers the sentences of these two rules, and makes no standing rule
for the other sentences of the operating documents.

The instructions are kept to a few sentences on purpose: the harness runs on
Fable 5.1 or later, whose prompting guide advises brief instructions over
enumerated formats (ADR-0212). The list of what the run decides sits in the
section on asking and not in the `--autonomous` item for two reasons: it
binds an attended run as well, and the item had no room for it under its byte
budget.

## Alternatives considered

- **Pack the context into tool-specific dialog fields (option previews) by
  convention** — this is what eventually worked in the original incident, but it
  binds the harness to one tool's question UI; other drivers have no such
  fields and the rule must degrade to inline text anyway.
- **Point the maintainer at the committed spec instead of briefing** — the
  draft is on the unit branch, but "go read a file on a branch" as the only
  context makes a mobile/away approval impossible; the path is included as
  the source of truth, not as the brief.
- **Have the orchestrator summarize the subagent's report from memory** — that
  is what failed on 2026-07-03: the orchestrator relays across a context
  boundary and thins the evidence with each re-ask. The agent that owns the
  context writes the brief, and the orchestrator's rewrite starts from that
  written brief.
- **Have the orchestrator relay the draft's briefs word for word, one per
  question the draft would ask** — rejected. The draft does not know what the
  maintainer has already been told, and it returned every question it had,
  blocking or not. On 2026-12-16 the lists that were passed on were asked
  back, and an ask that was answered at once had been picked out of
  five and rewritten by the orchestrator.
- **Join the questions that wait together into one question** — rejected: the
  one line that closed such a message pointed at numbers in the text above it
  ("questions 1 to 6"), and the maintainer could not tell what was being
  decided.
- **Do nothing (rely on the maintainer asking follow-ups)** — each follow-up
  costs a round-trip to a human who may be away for hours, and the answers
  keep coming from an orchestrator that no longer holds the details.

## Consequences

- A Gate 1 approval is decidable from the ask alone — including from a phone
  notification — instead of requiring interrogation.
- The maintainer receives fewer asks, each with one decision. What the run
  decided in the maintainer's place is on the issue and in the close report,
  where any single decision can be overturned.
- A run that holds several drafts asks about all of them in one message at
  its close, so one reply can release every held decision.
- The rule is prompt-convention, not code: it binds agents following
  `agent-runtime`, `unit` and `DELIVERY.md`, tool-neutrally (no dependence on any
  one question UI). No check reads an ask. The maintainer reads every ask, and
  a sentence of the section is read again when the maintainer asks back what
  an ask means although it was written to that sentence, or asks to have
  several put at once.
- Fallback ordering is explicit: question surface first, final-turn plain text
  when the surface is too small — never same-turn prose above a dialog, and
  never a bare pointer into the subagent's invisible report.
