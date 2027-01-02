# 0212 — Operating docs carry rules, not evidence — one home per rule, forensics live in the ADR, and every operating doc fits one byte budget

Status: Accepted (2026-09-01); revised in place 2026-09-04 — a
second compression pass over every operating doc against the model-specific
prompting guides, and the LOOP.md/skills budget lowered to the line it left;
revised in place 2026-12-12 — a readability pass against three
vendors' guides and one paper, and the rule that a budget is not met by
compressing a sentence; revised in place 2026-12-12 — the same
criteria plus criterion J applied to the comments, messages and test titles
of `packages/harness` and `scripts/`, the long sentences that the first pass
left in the operating docs repaired, and five insider terms replaced in the
operating docs, the tools and every ADR. The revision on 2026-12-13
specifies which evidence the ADR retains when an operating doc shrinks.
The revision on 2027-01-02 lets a rule carry as much reason as its reader
needs and retires the pointer from a rule to its ADR. A second
revision on that day measures the files that a skill splits off.

## Context

The operating docs — `AGENTS.md`, `LOOP.md`, `harness/.apm/skills/*/SKILL.md` — are
read by a model at the start of every loop iteration and every unit. Their
token weight is a per-run cost, and their prose style sets how well the model
follows them.

Both had drifted. Each incident appended a permanent narrative to the rule it
produced — dates, durations, PR numbers, measured quotes — and the same rule
came to be restated in up to four places (`LOOP.md`'s dispatch text, `unit`,
`ship-issue`, and the pin suite's fixtures). Measured over the two weeks to
2026-09-01: `AGENTS.md`, which has a byte budget, grew 4%; `LOOP.md`, which
has none, grew 50% (40,728 → 61,194 bytes); the `unit` procedure grew 70%
(41,661 → 70,637); and the prose-pin suite guarding their wording grew 241%
(233,083 → 796,004). The budget held the one file it covered, and the growth
moved to the files it did not.

The style also predates the current models. Anthropic's model-specific
prompting guides (Opus 4.8, Opus 5, Fable 5) are explicit that current models
follow brief instructions reliably, that over-prescriptive skills written for
older models degrade output, and that redundant emphasis and re-enumerated
behaviors add cost without adding compliance. Long forensic paragraphs were a
rational defence when models ignored short rules; they are now the more
expensive and less effective form.

The prose-pin suite (`packages/harness/src/agent-views.test.mjs`) had followed the text it
guards: multi-sentence claims scattered across long paragraphs needed windowed
co-occurrence patterns, negative pins, occurrence counts, and a
mutation-fixture layer testing the pins themselves. Most of that apparatus is
the cost of pinning long prose, not the cost of pinning rules.

## Decision

**Only some documents hold rules, and an ADR is not one of them.** Rules are
written in the operating docs, in the surface rule files under `docs/rules/`,
in the two canonical subdocs and in the design guideline with its ledger;
`docs/README.md` §Document kinds is the list. An ADR records why a decision
was made and what else was weighed, for whoever changes a rule or wants its
reason. When a document that holds rules and an ADR disagree, the document
that holds rules wins and the ADR is corrected.

**Rules, not evidence.** An operating doc states each rule as an imperative
and gives the reason beside every condition and every prohibition, in as many
sentences as the reader needs. Two are usually enough. It carries no ADR
number. Incident forensics — dates, durations, counts, PR numbers,
measured transcripts — live in the ADR (or the GitHub issue) and never in the
operating doc. When a new incident earns a rule, the rule goes into the
operating doc and the evidence the rule rests on goes into the ADR, in the
same PR. What the ADR receives is what the decision needs: the one-sentence
failure and the measurements that sized a number in the rule. The rest of the incident's
narrative, the order things were tried in and measurements no number rests on
stay in that PR's spec and in git history.

**A rule stands on its own.** The imperative plus its reason is what a reader
follows; nobody should have to open an ADR to comply. Until 2027-01-02 the
reason was limited to one clause and a rule could end with one pointer to the
ADR or issue that holds its evidence. Both are retired. A condition whose
reason did not fit one clause looked arbitrary to a reader who had not seen
the work behind it, and such a reader cannot judge whether the rule covers
the case that they face. A number gave that reader nothing to do: it
interrupted the instruction and sent them to a document that holds no rule.
The pointer had existed for the editor, to show where a rule's evidence
lives and to stop a settled decision from being reversed unnoticed. The
editor now finds the record through `docs/decisions/README.md`, and
`AGENTS.md` already tells them to read the existing ADR before revising a
decision. One exception remains: when opening or editing an ADR is itself a
step, that step names the file. The pointer was the shape that
agent-instruction files in the wild use (e.g. openai/codex's `AGENTS.md`
citing lint canon and an exemplar PR per rule; pycaret's citing
`DECISIONS.md` — "if an option feels wrong, check here; it's probably already
been litigated"). It was weighed again and dropped for the reasons above.

**One home per rule.** Every rule has exactly one home in a document that
holds rules; other docs reference it rather than restate it. A rule that
binds one path or task has its home in that surface's rule file. The
assignment among the operating docs: `ship-issue` holds
the rules for shipping mechanics (branch → commit → PR → stack → merge),
`unit` for the unit lifecycle (grounding, claim, sizing, judge, exit line),
`DELIVERY.md` for the driver of one issue (claim, dispatch, gates, recovery),
`agent-runtime` for runtime-specific continuation, waits, child communication,
and connection readiness, and `AGENTS.md` for repo-wide conventions. A dispatch prompt names the child's procedure and the
per-dispatch facts (unit, phase, population, takeover marker); it does not
restate the procedure the child already reads. The rules for whoever edits an
operating doc or a rule file — the shape of a rule, this assignment, what a
rule may not carry and the byte budget — are carried by
`docs/rules/operating-documents.md`.

**Pins guard decisions, not prose volume.** The prose-pin suite is retired
entirely (2026-09-05, ADR-0220): a pin on a rule's wording fails on every
legitimate rewording and catches no drift a reviewer would miss. What remains
machine-enforced is the byte budget below.

**Every operating doc fits one byte budget.** `AGENTS.md` keeps its existing
gate and premise (ADR-0003). `DELIVERY.md` and `ISSUES.md` of `ship-issue`, `QUOTA.md` and `CODEX.md` of `agent-runtime`, `REPLAY.md` of `sweep-quality-issues`, every `harness/.apm/skills/*/SKILL.md`
and every surface rule file under `docs/rules/`
share one red line, enforced in `packages/harness/src/harness-pins.test.mjs`, set at two thirds of
`AGENTS.md`'s. Each file is measured alone. The rule files are under the line
because a budget on some documents moves their growth into the documents that
have none: in September the growth left `AGENTS.md` for `LOOP.md` and the
skills, and on 2026-12-14 it left `AGENTS.md` for the ADRs (ADR-0003). When a
doc reaches the line, its evidence and history move into the corresponding
ADR, or a rule is retired. A rule itself never moves into an ADR: it
goes by the order of rule homes in `docs/README.md` §Document kinds — a check
first, then the rule file of the one surface it binds, and `AGENTS.md` only
when it binds every unit. A rule file at the line is split by surface. A skill
at the line moves the part that only one task or one runtime needs into a file
under its `references/`, and that file is measured too. The budget is never raised.

**What a rule may not carry.** The second pass (2026-09-04) applied the
model-specific prompting guides for the models that run this harness: an
instruction to verify, re-check, or double-check work the model already
performs is removed, because it compounds with the model's own behaviour
and adds cost without improving results; emphatic restatement (capitals,
bold, "never assume") is kept only on the words that carry a rule's limit;
a rule's reason stays beside the rule, and what it was measured against goes
to the ADR; and a passage a child procedure already reads (its own steps,
the dispatch mechanics) is referenced by name, never restated. The pass
took roughly 40% off `LOOP.md` and `unit` and a quarter off `AGENTS.md`
without retiring a pinned rule; passages other guard suites pin by shape (the
supply-chain and container-image bullets, the frozen-base recipe) keep their
wording.

**The budget is not met by compressing the sentence.** Under a byte
budget a writer does what a model does under pressure for short output: drops
`that` and `which`, chains nouns, and coins short terms on the spot. When a doc reaches its line, move evidence into the corresponding ADR,
or retire a rule; do not shorten a sentence by any of those three
means. When a repair makes a sentence readable and longer, move evidence out
of the same doc to make room. When there is no room, list the repair as left
over and keep the line where it is.

**Prose for a person has one rule, in `AGENTS.md`.** An agent writes issues,
PR bodies, specs, reports and briefs for a reader who saw none of the work.
The rule's terms come from the paper below, which measured English only.
Applying the rule to Japanese prose (keep the particles, give each sentence a
subject that can act) is this repository's extension, not the paper's finding.

## The 2026-12-12 pass over the operating docs: sources, criteria and counts

On 2026-12-12 an agent read `AGENTS.md`, `LOOP.md`, the 18
`agents/skills/*/SKILL.md` and `specs/_template.md` against the three
vendors' prompting guides and one paper. It changed one spot at a time,
rewrote no doc whole and retired no rule. Every page was read on that day;
none shows a revision date.

| Source    | Page                                                                                                                                                                 |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Anthropic | [Prompting best practices](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices)                                 |
| Anthropic | [Prompting Claude Fable 5.2](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-fable-5-2)                                    |
| Anthropic | [Prompting Claude Fable 5.1](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-fable-5-1), the sections on density and chat  |
| Anthropic | [Prompting Claude Opus 5.5](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5-5), read during the review of the tools |
| OpenAI    | [Prompting guidance for GPT-5.6 Sol](https://developers.openai.com/api/docs/guides/prompt-guidance-gpt-5p6)                                                          |
| OpenAI    | [latest-model](https://developers.openai.com/api/docs/guides/latest-model), its prompting best practices                                                             |
| Google    | [Prompt design strategies](https://aistudio.google.com/docs/prompting-strategies)                                                                                    |
| Paper     | Clark, Martin and Mahowald, [arXiv 2610.29162v1](https://arxiv.org/abs/2610.29162) (21 Oct 2026)                                                                     |

The criteria that come from the guides, and the number of spots changed:

| Criterion                                                                                          | Source                                            | Changed |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------- | ------- |
| A. Capitals or bold on a word that does not carry a rule's limit                                   | Anthropic, OpenAI, Google                         | 42      |
| B. `never` or `always` on something that has exceptions                                            | Anthropic (Fable 5.2), OpenAI                     | 0       |
| C. A standing instruction to delegate, where no separate context is structurally required          | Anthropic (Fable 5.2)                             | 1       |
| D. Stacked cautions, re-checks and stop conditions whose reason no longer holds                    | Anthropic (Fable 5.2), OpenAI                     | 0       |
| E. A hard cap on the lines or sentences of prose written for a person                              | Anthropic (Fable 5.2), OpenAI                     | 3       |
| F. Asking for written-out thinking, for less thinking, or showing a token budget                   | Anthropic (Fable 5.2), Google                     | 0       |
| G. Saying only what not to do                                                                      | Anthropic                                         | 0       |
| H. One rule stated twice in one doc with different content                                         | OpenAI                                            | 1       |
| I. An insider term used without explanation                                                        | Google, Anthropic (Fable 5.1)                     | with 2  |
| J. A comment that the code already explains, or that carries an issue number or an incident's date | Anthropic (Prompting best practices), `AGENTS.md` | —       |

- A: capitals stay on words of count, order and scope, such as `ONE`, `LAST`,
  `SAME`, `ONLY`, `EVERY`, `NOT` and `STOP`.
- B: all 154 uses of `never` and `always` were read. Each states a rule
  without an exception, which is how the Fable 5.2 guide says the model reads
  the word.
- D, F and G: nothing was found; the 2026-09-04 pass had already removed
  these.
- E: the caps in `unit`'s draft return and in the template's Goal became a
  reader and a purpose.
- H: `AGENTS.md` stated the lint, typecheck and format rule in two sections;
  it now states it in one.
- J: the best-practices page asks for a comment only where the reasoning is
  not self-evident, and `AGENTS.md` keeps issue numbers out of comments.
  The review of the tools added criterion J for code comments. Operating
  docs have none, so the review of those docs counted none.
- The agent reviewing the tools read "Prompting Claude Opus 5.5" on the same
  day. It adds no criterion for operating docs. It tells a harness to name the
  forms of an early stop that it wants the model to avoid, and `LOOP.md`
  already carries that rule.
- Not adopted from the guides: a sentence that tells the agent that it owns
  the code (the Fable 5.2 guide reports that it brings changes that nobody
  asked for), and a sentence that tells it not to stop early (`LOOP.md`
  already carries that rule).

The paper's authors count six features in English written by models and
compare them with human text and with paraphrases. The authors ran no reading experiment
of their own: that the features cost a reader effort rests on earlier work.
All nine frontier models that they compared with human text overused the
first two features, and most overused the third, fifth and sixth in
conversation. The authors' hypothesis is that training for dense output moves
a model away from how people write; they offer their fine-tuning experiment
as a proof of concept.

| Criterion                                                        | Example repaired here                            | Changed | Left |
| ---------------------------------------------------------------- | ------------------------------------------------ | ------- | ---- |
| 1. An inanimate subject with a verb that people or animals do    | `a later label loses the race`                   | 21      | some |
| 2. Words rarely seen together: a term or metaphor coined at work | `the shelf`, `the rail`, `a review that starved` | 35      | some |
| 3. Three or more nouns in a chain                                | `the fail-closed annotation's last SDK result`   | 2       | most |
| 4. A noun used as a verb                                         | `seat the judge`, `parked the PR`                | 5       | some |
| 5. A relative clause without `that` or `which`                   | `the files you both touched`                     | 16      | some |
| 6. A long distance between a word and the word it depends on     | —                                                | 0       | all  |

## The 2026-12-12 pass over the tools and the leftovers

The same day, a second pass read the comments, messages, usage text
and test titles of `packages/harness` (52 tools, 58 suites) against criteria
A–J and 1–6, and put the Japanese in `scripts/` into English. It changed one
spot at a time and changed no rule, identifier, CLI flag or JSON key. Each
reader tallied the counts as they edited; "about" marks an estimate.

| Where              | What was changed                                                      | Count       |
| ------------------ | --------------------------------------------------------------------- | ----------- |
| `packages/harness` | J (issue numbers in the tools' text 235 → 7, in the suites 872 → 261) | about 850   |
| `packages/harness` | I                                                                     | 70          |
| `packages/harness` | criterion 1                                                           | 30          |
| `packages/harness` | criterion 2                                                           | about 190   |
| `packages/harness` | criterion 3 / 4 / 5                                                   | 2 / 17 / 1  |
| `packages/harness` | A / H                                                                 | 2 / 1       |
| `packages/harness` | an error message that did not name the next command                   | 9           |
| `packages/harness` | B–F and G, apart from those messages                                  | 0           |
| `scripts/`         | lines holding Japanese (plus `biome-plugins` 2 → 0)                   | 850 → 382   |
| `scripts/`         | J / criterion 1 / criterion 2                                         | 59 / 9 / 26 |
| `scripts/`         | criteria 2 and 4 together (`redden`, `re-arm`)                        | 16          |
| the operating docs | criteria 3 and 6, in the sections the first pass left                 | about 75    |

The issue numbers left in the tools are fixture data and naming examples. The
382 Japanese lines left in `scripts/` test the product's Japanese: the i18n
catalog samples and the e2e copy ledger, the subject rule's word tables, its
sample sentences and the ledger's `subject` field, the grammar that reads a
retirement claim and its samples, the OG card sentence, Japanese file names,
multibyte samples, and comments that quote product UI copy. In
`packages/harness` 63 Japanese lines stay: the title inputs that the
neighbour scan tokenises, the `解消` marker for closed waits in older
entries of the untracked `PROGRESS.md`, and five suites that test byte
counts, titles without Latin letters and non-Latin round trips with
Japanese input. In the operating docs the
Japanese lines that stay read characters that existing issue bodies and titles
carry.

What is left, and why:

- `arm` and `re-arm` for a watch, `pay` for a gate, `redden`, `land` and a
  document that `owns` a rule are replaced in the operating docs, the tools and
  every ADR: a watch starts and starts again, a gate runs, a guard turns red
  or fails on a break, a PR merges, and a document holds the rule for
  something.
- `owner` and `owned` stay where a run or a person holds a reservation or a
  hold. The reservation record's key and the `--owned` flag use the same word,
  and the tools read reservation records that live outside git.
- `draft seat`, `filing seat` and `this seat` stay. The neighbour scan's
  records in four repositories' `specs/` are written in them.
- Code identifiers and JSON keys (`landed`, `landedAt`, `owner`, `"seat"`)
  stay, and so do ADR file names: `specs/archive/` and the other repositories
  link to them. The titles of ADR-0150, 0184, 0227, 0240, 0242, 0243, 0260
  and 0264 changed; their file names did not.
- `owning` follows `owns`: the docs now say the gates that check a file and
  the guides that cover a change. `ownership` and an `owning module` stay where
  a run, a person or a module holds a reservation, a data row or a table's
  writes (ADR-0101's owner registry), and a module or a product still owns
  its duty (the auth library owns identity, Sentry owns application errors).
  A Node timer is still armed.
- Renovate's automerge is a switch that a commit turns off and a rebase
  leaves on; `arm` and `disarm` no longer name it.
- `sweep-quality-issues` keeps only the rules that no other document holds and
  points at `packages/evals/README.md` and `apps/backend/src/testing/README.md`
  for the collector's and the writer's commands, which those READMEs hold.
- `LOOP.md` step 3 now names the event that `a hijack` stood for: a child that
  switches branches or commits in the orchestration worktree.

## Alternatives considered

- **Compress the prose but keep the pin apparatus** — rejected: most of the
  apparatus (windowed gaps, scatter fixtures, count invariants, pin-mutation
  tests) exists because the pinned claims spanned scattered multi-sentence
  paragraphs; after compression those shapes no longer exist, and the
  apparatus would pin sentences that are gone.
- **Budgets only, no style rule** — rejected: the budget says when to cut, not
  what; without the style rule the cut is adversarial (whatever fits) instead
  of principled (evidence out, rules stay).
- **Keep restating rules at each site that needs them** — rejected: the
  restatements drifted (the pin suite grew parity tests solely to hold copies
  equal), and every copy multiplies the token cost of a rule change by its
  site count.
- **Let a rule that binds one surface live in the ADR that decided it, behind
  an index from `AGENTS.md`** — this stood for one day from 2026-12-14 and is
  rejected: an ADR also holds the context, the alternatives and the
  measurements, so checking one rule meant reading between 4 KB and 100 KB,
  and the ADRs have no budget, so the rules had moved to the one kind of
  document that can grow without a red.
- **One budget over the sum of related files** — rejected: which files count
  as related has no stable definition, and a sum would be measured on every
  edit of any of them.
- **Load a surface's rules automatically from the path being touched** —
  rejected: a session that only passes through a path would be made to read
  its rules, and the role that drives the whole loop passes through most
  paths. A reference that the reader follows when the work calls for it costs
  nothing until then.
- **Put the rule files where a runtime loads them by itself** (a runtime's
  own rules directory, a nested `AGENTS.md`) — rejected for the same reason:
  that is automatic loading under another name. `docs/rules/` is a directory
  that no runtime reads unasked.

## Consequences

- Per-iteration and per-unit context cost drops to roughly a quarter of the
  pre-decision weight, and diffs to operating docs become reviewable in place.
- The rules themselves are unchanged: the rewrite that shipped with this ADR
  maps every prior rule to a new home or an explicit retirement, and the pin
  suite is that map's enforcement.
- Risk: a nuance that lived only in a narrative is lost. Mitigation: the
  narratives stay in their ADRs and issues, and a lost nuance that bites
  again returns as a rule with its reason beside it.
- Follow-up: `docs/domain-conventions.md` (same standing, ADR-0003) is not
  covered here and gets the same treatment on its own decision.
