# 0019 — Eval framework: deterministic golden-dataset tests on every PR, a Promptfoo live judge nightly and on demand

Status: Accepted (2026-06-23)

## Context

LLM output quality regresses silently. The repository needs a deterministic
per-PR floor and a live judge gate for the behavior that keyless checks cannot
measure. Both layers must stay in
TypeScript (ADR-0001) and must evaluate prompts that production actually calls,
not synthetic pilot prompts with no consumer. This is the generation axis that
complements ADR-0017's retrieval metrics.

## Decision

Use two TypeScript layers over per-lane golden datasets
(`@matchwire/evals/src/golden-*.json`, one lane per shipped prompt):

- **Deterministic checks are the always-on PR tier.** The golden-dataset tests
  and the repository's own deterministic asserts (`promptfoo/numeric-pin.mjs`,
  `promptfoo/length-cap.mjs`) run as unit tests in every PR's `check`. They
  provide the stable floor even when no model API key is available.
- **Promptfoo is the live LLM-judge tier.** `promptfooconfig.yaml` runs on
  `main` only, nightly or started by hand. Its keys are secrets of the
  `llm-eval` environment, which admits runs on `main` only. A PR's author
  judges a changed lane locally with their own key
  (`pnpm --filter @matchwire/evals eval:ci`), and may start `eval.yml` on
  `main` after the merge. Each case evaluates the real prompt imported from
  `@matchwire/prompts` and must pass its absolute rubric. Promptfoo is invoked at an exact version with `pnpm dlx`, outside the install
  graph.

The eval target is structurally tied to shipped prompts: every lane maps to a
prompt production code calls, `promptfoo/prompt.mjs` throws on an unknown
`vars.task`, and the LLM-ops ship checklist reconciles lane inventory with call
sites. A deterministic feature such as `buildMatchRationale` does not receive an
LLM eval lane merely because its output is prose.

Live grading uses the Anthropic provider so generation and grading need one
`ANTHROPIC_API_KEY`, while keeping the roles separate: generation uses the
`fast` role, the one the product's code calls, and grading uses the `reasoning`
role. Tests pin that separation so a model-role change cannot silently make the
generator judge itself.

Generation calls the model the way the product's call site does, through this
repository's own Promptfoo provider (`promptfoo/generate.mjs`). A lane whose
name is registered in `STRUCTURED_OUTPUT_SEAMS` answers through `generateObject`
with the schema registered there, the same object the product sends, and the
grader reads that answer as JSON. Every other lane answers through
`generateText`. Neither call sets a temperature or an output ceiling, because
the product sets none. A test fails when a registered name has no lane, because
that seam would otherwise be measured as text without anyone noticing. The gate measures the model call and nothing after it: the seating
and clean-up that a call site applies to an answer are deterministic, and unit
tests hold them. It does not apply the call sites' deadlines either.

Judge hygiene is part of the gate:

- The grader first critiques the output against the case rubric and then emits
  one binary verdict. `score` is either 0 or 1 and every rubric must pass; no
  weighted partial score can hide a failed requirement.
- The grader's output ceiling, which its thinking and its text share, is set
  in `promptfooconfig.yaml` above the longest thinking the grader has needed,
  so a local run and the nightly grade with the same value. Promptfoo's
  default of 2,048 tokens left 6 cases without a verdict in the 10 runs from
  2026-12-13, after the generation moved to the `fast` role; the grader's text
  never passed 669 tokens, so the calls that reached the ceiling were spending
  it on thinking. The ceiling is raised only after the outputs a run saved are
  graded again, at least twice at the old value and twice at a candidate
  value, and no lane's summed pass count moves by more than twice the
  difference between the two runs at the old value, or by 2 when that is
  larger. A ceiling above the candidate needs only the outputs whose grading
  used the most tokens checked once more, since a higher ceiling changes
  nothing for a call that already finished under the candidate. The ceiling is
  8,192 on that basis: at 4,096, 297 saved outputs gave no case without a
  verdict and no lane outside that bound, but one call used 3,079 tokens;
  graded once at 8,192, the 14 outputs whose grading had used 1,800 tokens or
  more peaked at 2,815. An earlier single run with a higher ceiling, when the
  grader did not count its thinking against the ceiling, moved lanes the
  change never touched and was reverted.
- Position swapping is required only if a comparative/pairwise assertion is
  introduced. Single-output rubric grading has no positions to swap.
- A panel of judges is adopted only when at least three disjoint, economical
  judge models are available, or when a person reading a red night's grader
  reasons finds the single judge wrong in a way a rubric's wording cannot
  repair. One provider that spends one model on generation and another on
  grading leaves a single further model, which does not form a useful
  three-model panel.
- 2026-07-26: the re-adoption trigger fired — a one-off Cohen's κ between
  maintainer labels and the judge's verdicts gave κ = 0.163 over 44
  labels. Diagnosis: all 10 disagreements sat
  in the two free-text generation lanes (`draft_application_text`, `rewrite`)
  and repeated symmetrically across locale pairs, while the 27
  extraction/classification cases agreed perfectly — indicting rubric wording,
  not single-judge capacity. Response: rubric-wording repair —
  value-based fact preservation, an instruction-overrides-length clause, an
  explicit same-language requirement for `FACT_NEEDED` questions,
  skill-derived-claim and proper-noun-script clauses in the draft rubrics, and
  a no-added-requirements instruction in the grader meta-prompt. A panel of
  judges (PoLL) is declined: the three-disjoint-judges front condition above
  is still unmet (one provider; with one model generating and another grading,
  a single further model remains).

Every live run judges every lane the same way, whoever started it. Its verdict
(`eval:floor`) has two parts:

- **Every case passes its rubric.** One non-passing case, a failure or an
  error, fails the run.
- **Every lane has results.** The lanes are the `vars.task` values
  `promptfoo/tests.mjs` builds cases for; a lane with no result row at all
  fails the run, because no per-case verdict can see a lane that ran nothing
  . An empty list of lanes fails too, since it would check nothing.
  These and the other wiring faults, a taskless row and empty results, lead
  the report.

How the verdict is read and reported:

- GitHub refuses a run started on any ref but `main` before its first step.
  On a PR's branch that red is a check on the head, and the merge gate
  (ADR-0007) counts it. Starting the run again cannot turn it green; a new
  commit leaves it behind.
- A run on `main` writes its scores to Langfuse. A refused run never reaches
  that step.
- Every non-passing case is reported with its lane, case name, failed assert
  and the grader's reason, and the results JSON is uploaded, so an unstable
  lane can be diagnosed from the run that showed it. The report is written
  twice: in the job log, and as the case's own annotation on the check run,
  which is still there after the log and the upload have expired. An
  annotation is one line of at most 4,000 characters with the fixed wording
  first; the grader's and the model's words reach the runner with every
  control character replaced and `%` escaped, so they stay text and never
  become a workflow command. A log line is held to the same end by its own
  means, because the runner takes a line of a step's output as a command when
  `##[` stands anywhere in it or `::` opens it: every control character is
  replaced, `##[` is written `## [` and a leading `::` is broken by a space,
  while `%` is left alone — the runner decodes it only inside a command, and
  an escaped one would misquote the reason. A line holding none of these is
  printed as it is. The report reads each row through the same
  rename the nightly's entrance applies, so a results file that skipped the
  entrance still names a refused call by its one word.
- A case the grader returned no verdict on is reported as not graded, and
  fails the floor like any other non-passing case: a case without a verdict
  has not passed its rubric. The report reads Promptfoo's own mark
  (`metadata.graderError` on a grading component: an empty reply, a refused
  grader call, a reply Promptfoo could not read) and never the reason's
  wording. A case is not graded when every failed assert carries the mark;
  one unmarked failed assert makes it an ordinary failure. Its annotation
  says so in place of "did not pass", its log headline adds it, and each
  marked assert
  carries the grader's completion and reasoning token counts when the
  results record them — an output ceiling spent on reasoning and an empty
  answer then read differently after the artifact has expired. The lane
  counts and the exit code are the same either way.

What a live lane writes into its job log when the provider fails it is decided
by the lane's own code, never left to the test runner or the SDK:

- **A provider failure is named by one word from a closed vocabulary**
  (`provider_401_invalid_api_key`, `provider_403`), in one fixed sentence, and
  the lane stays red. A failure here is a call the provider did not answer
  with success. The provider's own wording, the response body and headers,
  the text that was sent and the request URL are not written to the log. A
  provider's wording for a key it refuses can quote part of that key, in a
  masked form of its own that the runner's secret masking does not recognise,
  and a job log is readable by everyone who can read the repository for as
  long as it is retained.
- This binds the lanes whose printing is this repository's code: the live
  golden retrieval lane (`golden:live`, where `runGoldenLive` rethrows an
  embedding failure as a plain `Error` holding a fixed sentence and the word
  from `embeddingFailureCause` — a test runner prints a thrown error with its
  whole `cause` chain and every field it carries) and the structured-output
  smoke (`smoke:live`).
- **The one exception is a 400 in `smoke:live`**, which keeps the provider's
  wording. That lane exists to learn why the provider refuses a schema, the
  reason lives only in that wording, and a 400 answers the body that was sent
  — this repository's own schema and one fixed sentence.
- A failure that is not the provider's (a database that cannot be reached, a
  case without results) is printed as it is; reading it is what the lane is
  for.
- **The Promptfoo run is started through this repository's own entrance**
  (`eval:live`), because Promptfoo prints the whole response body of every
  call a provider refuses and writes the provider's wording into its results.
  The entrance keeps Promptfoo's own output out of the job log and prints a
  summary of its own: the exit code, the number of lines withheld, the case
  counts and the count per word. Promptfoo writes its results where only the
  entrance looks, and the file the workflow uploads is written from them with
  each provider sentence renamed to `provider call failed (<word>)` — the
  word is `provider_<status>` when the sentence ends in the status Promptfoo
  appends, otherwise `provider_error`. The sentences are collected where
  Promptfoo marks them (a row whose `failureReason` is the error value, a
  grading component whose `metadata.graderError` is true) and renamed in
  every string that holds one, so the floor's report and the artifact read
  the same renamed text. Promptfoo puts the same two marks on failures that
  are not a provider's — a timeout, an exception from this repository's own
  prompt or assert code, a grader reply it could not parse — and those stay
  as they are: a marked sentence is renamed only when it opens the way
  Promptfoo's Anthropic provider opens one (`API call error:`, `API error:`) or ends in
  that status. Only grading reaches Promptfoo's own provider: a generation
  that fails is already named by this repository's provider, as
  `generation failed (<word>)`, where the word comes from
  `providerFailureWord` or `llmFailureReason`, and the entrance's count per
  word covers grading alone. An answer the schema refuses fails its case, as
  the product has no answer to use then either. A night on which Promptfoo
  itself fails is read by running `eval:ci` locally, which prints as
  Promptfoo does.
- **The Langfuse write-backs name a refused request by its status and a
  thrown one by the error's type**, and write neither Langfuse's response
  body nor the thrown text, which can carry the request URL.
- The steps that run Claude Code print through an action and a CLI this
  repository does not own, and what a refused token puts in a public place
  differs by step. Measured in a container with no network, against a
  loopback endpoint answering 401 and 403: CLI 2.1.236 (the harness
  steps) and CLI 2.1.278 (the one action v1.0.231 installs) both
  exit 1, write nothing to stderr, and pass the `message` of the response
  body through — as the one stdout line of a plain `-p` run, and in the
  assistant and result events of a `stream-json` run, whose assistant event
  also carries the response's request id. Neither version wrote the token,
  or a run of eleven or more characters of its random part, to stdout,
  stderr or its config directory; the session file in that directory keeps
  the message and the request id. So the action prints fixed fields only;
  the review workflow's own step prints the first 120 characters of the
  result text, which holds that message, beside the status; the harness
  steps read the stream in memory, print closed words, and upload a record
  with no field for it. What the real provider
  puts in a 401 body is unconfirmed — the measured body was written here —
  so this rule claims that the message is passed through, not that it is
  harmless; the next real 401 is read from its run log by count and line
  number.
- A filter that scrubs key-shaped strings from a step's output is declined:
  the provider chooses how it masks a key, so a pattern list always trails it,
  and the sent text and the URL have no shape to match.

DeepEval remains outside the stack. It is adopted only when production-trace
RAG metrics such as faithfulness or groundedness require capabilities that the
TypeScript layers lack.

## Alternatives considered

- **Promptfoo for every PR and the local loop** — live grading is costly and
  non-deterministic, while a Vitest-native loop is faster for authoring. The
  deterministic tier runs on every PR; Promptfoo runs scheduled and opt-in live
  judgment.
- **A single aggregate threshold** — permits strong cases to outvote a failed
  requirement. Binary per-case rubrics make every failed requirement visible.
- **Generate every lane as text** — it aligned
  the model and left the call shape, so the 11 lanes the product calls through
  `generateObject`, 118 of the 160 cases, were judged on an answer no user
  receives. The two shapes disagreed in both directions. A text answer can
  correct itself in the middle: on a salary condition that names no amount it
  passed, while all ten structured answers turned away every candidate who had
  registered a salary wish. A reply that passed ten of ten in the
  product's shape passed two of five as text. The rules a schema's
  descriptions carry never reach a text call, which may explain the second gap;
  nobody measured that.
- **Keep Promptfoo's own provider for the text lanes** — it trims every line
  of a plain prompt and drops the blank ones before sending it, so it did not
  send the text the product sends.
- **Measure both shapes every night** — raises the nightly cost by about three
  quarters and keeps a verdict on an answer that no caller asks for.
- **Run the call sites themselves, with their seating** — their inputs and
  outputs differ, so every assert and rubric would be rewritten to re-test code
  that unit tests already hold.
- **Declare the schemas as tools in Promptfoo's own provider** — copies the
  SDK's conversion of each schema into the config, where it can drift from what
  the product sends.
- **A committed per-lane baseline ledger with a regression delta** —
  every one of the 18 lanes was anchored at 1.0, so the floor was already red
  whenever the delta could be, and the one break the delta alone caught, a
  lane that produced no results, is now part of the floor.
- **Start a PR run by a label** — GitHub cannot filter `labeled` by
  the label's name, so every label added to any PR started a run: of the last
  1,000 runs the trigger started (2026-10-29 to 2026-12-14), 996 skipped every
  job. A push to a labelled PR did not re-run it either. The run
  would also need the keys on the PR's ref, which the next alternative
  declines.
- **Let a PR's author start the run on the PR's branch** — the five keys would
  have to sit where a workflow on any branch can read them, as repository
  secrets or in an environment that admits every branch. Anyone who can push a
  branch could then read them. The same cases run locally with the author's own
  key. The cost is that a PR's live result is not a check on its head.
- **Judge a PR run only on the lanes whose eval input changed, by a committed
  fingerprint ledger** — it kept unrelated flakes
  from reddening a PR, but it needed a ledger, a recomputation, a second
  checkout of `main` and a keyless test to keep the ledger fresh. No live run
  judges a PR's head, so a flaky live case cannot redden a PR.
- **Retry failed cases, or majority-vote them** — passes a
  diff that made a case fail half the time, and raises live cost. Calling
  only the grader again is the same retry.
- **Count a case without a verdict as passing, or as a warning** —
  a diff whose output stalls the grader would go green.
- **Exempt the `eval` check from the merge gate** — ADR-0007 already rejects
  workflow-level trust the gate cannot verify; the fix belongs to the check
  that emits the red.
- **Hand-rolled evaluation harness** — duplicates dataset execution, grader
  integration, and reporting already provided by Promptfoo.
- **A local inner loop on Evalite, with `autoevals` scorers** — no
  `*.eval.ts` lane was ever written, its `better-sqlite3` store is denied a
  build so the loop cannot start, and the package barrel that re-exported the
  two scorers had no importer. Iterating on a prompt is a local `eval:ci` run
  over the same cases.
- **A standing Cohen's κ scaffold over maintainer labels** — it was
  measured once (2026-07-26, above); the label set had since shrunk to 19
  labelled entries of 26, below the 20 its own reader treats as signal, and
  nothing read it. Whether the judge is wrong is read from a red night's
  grader reasons, which every failed case already reports.
- **DeepEval immediately** — introduces Python before a shipped metric needs
  it.
- **A permanent multi-judge panel** — multiplies live cost without enough
  independent judge families; the explicit adoption triggers above are more
  defensible.

## Consequences

- Every PR has a keyless deterministic quality floor. Live regressions fail a
  run on `main`, nightly or started by hand, when the key is configured. They
  show after the merge unless the author ran the changed lane locally.
- Golden coverage grows per shipped prompt; removing a production prompt also
  removes or reassigns its lane, so no evaluation can survive as an orphaned
  pilot.
- Grader-model changes are reviewable diffs rather than hidden configuration
  drift.
- Live judgments are deliberately not byte-deterministic. The binary rubric
  and model-role separation bound that uncertainty.
