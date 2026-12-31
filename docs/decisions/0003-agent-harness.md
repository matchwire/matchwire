# 0003 — AI agent harness & loop engineering

Status: Accepted (2026-06-23, revised 2026-07-19, 2026-08-22, 2026-08-25, 2026-08-27, 2026-09-05 — the history-derivation and workflow-contract gates retired, ADR-0220); revised in place 2026-12-13 — the retired gates shrunk to a few lines, and the compression lane now says what an ADR receives; revised in place 2026-12-13 — the warning band, the growth report and the per-section table removed, the green line kept; revised in place 2026-12-14 — surface rules reached through an index

## Decision

- **Single root of instructions, with a referenced canonical subdoc:**
  `AGENTS.md` is the canonical root; `CLAUDE.md` delegates to it. Any
  AGENTS.md-aware agent (Codex, Cursor, Copilot, Gemini CLI, Aider, …) is
  supported via that file; Claude Code is primary. Two canonical subdocs carry
  the same standing and editing conventions as the root, each reached through
  a mandatory pointer bullet in `AGENTS.md` §Conventions (read before touching
  product/domain code): `docs/domain-conventions.md`, the domain-invariant
  §Conventions bullets, and `docs/product-canon.md`, the product canon — who
  does what, the flow, the legal line and the vocabulary every spec declares
  Product canon compliance against; it is the community edition's canon, and
  the commercial edition's additions are a separate document in the private
  repository that reads on top of it. Runtimes auto-inject only the root, and the model reads a
  subdoc by reference, so the subdocs carry no size gate.
- **The root holds what binds every unit, and an index for the rest.**
  `AGENTS.md` states the rules that apply to any unit, the pointer bullet to
  the two subdocs, and a surface index: a table whose rows name a path, or a
  task that no path expresses, and the rule file to read before touching it.
  A rule that binds only one surface is written in that surface's rule file
  under `docs/rules/`, one file per surface, and reaches agents through its
  row. A rule file states each rule so that a reader can comply without
  opening anything else, and cites the ADR that holds the reason. Every unit
  pays for the root on every turn, and a rule that one surface needs was
  crowding out the rules every unit needs: on 2026-12-14 the root stood 347
  bytes under the budget, 28 of its bullets bound a single surface, and
  product and CI pull requests kept adding or restating their own surface's
  rule in it.
- **An ADR holds no rule.** An ADR records why a decision was made and what
  else was weighed; the rule that the decision produces is written in a
  document that holds rules, and `docs/README.md` §Document kinds lists
  which documents those are. When such a document and an ADR disagree, the
  document that holds rules wins and the ADR is corrected. The failure this
  rules out: on 2026-12-14 the 28 single-surface bullets (11,217 bytes) left
  the root for the 41 ADRs they cited, 589,048 bytes that have no budget, the
  index sent a reader to between 4,116 and 99,792 bytes of ADR to check one
  rule, and every check stayed green because the gate's own message named
  that move as the remedy.
- **Byte budget (CI-gated):** the root `AGENTS.md` must stay under
  **24,576 bytes** (75% of Codex's `project_doc_max_bytes` default of
  32,768 — the injection truncation limit). `pnpm agents:sync` /
  `pnpm agents:check` (wired into `pnpm check` and CI) hard-error when the
  root reaches the budget or loses the subdoc pointer. When the budget is
  reached, the remedy is structural, never a `project_doc_max_bytes` bump
  (guarded by a regression test on `.codex/config.toml`). A **domain**
  bullet moves into `docs/domain-conventions.md`. Any other rule moves by
  the order of rule homes, which `docs/README.md` §Document kinds states: a
  rule that an existing guard already fails on shrinks to the rule and the
  guard's name; a rule that a check can hold by reading code, configuration
  or a tool's output becomes that check, with the remedy in its error
  message; a rule that binds one surface moves into that surface's rule
  file; and only a rule that binds every unit stays in the root. A rule
  never moves into an ADR. What may move into the ADR that a rule cites is
  the rule's evidence and history — verify that the cut detail exists there
  and add it in place where missing. The detail the ADR must hold is what
  the decision needs: the one-sentence failure and the measurements that
  sized a number in the rule. The incident's narrative and measurements no
  number rests on stay in that pull request's spec and in git history, where
  they are not lost either.
- **What the gate says before it says stop:** the red line alone
  made every unit that wanted to add a line run its own byte survey — 15 specs
  under `specs/` re-measured this budget by hand, and two abandoned a
  convention they had already written because the arithmetic did not fit. So
  the same gate also prints
  `AGENTS.md <bytes> B / <budget> B (<left> B left, <percent>%)` on the
  **green** path, every run. That line sets no exit code: `errors` alone sets
  the exit status.
- **No warning band and no growth report.** The gate used to warn when
  the file came within 1 KiB of the limit, report the bytes a diff added
  over a baseline commit from local refs, and print each section's size
  on request. We removed all three reports. The
  band never changed the exit code, and on 2026-12-13 `AGENTS.md` stood inside
  it at 24,388 of 24,576 bytes, so every diff that grew the file by one byte
  was warned at and the warning separated nothing. The bytes a diff adds are
  what `git diff --stat` already reads. With the baseline gone the gate reads
  no git history, and the CI lane that runs it, `ci.yml`'s `check-rest`,
  checks out at the default depth (ADR-0220).
- **The remedy the gate PRINTS is one that can be taken.** Until
  then, the gate said only "move a domain bullet into the canonical subdoc" —
  and that move has been used up since `3addbdd90` moved the last
  domain-invariant bullets out, leaving only the mandatory pointer bullet, which
  cannot be moved. A gate that names a remedy nobody can take points at an
  exit that is closed. The red message therefore carries the order of rule
  homes too, and says that evidence may move into the ADR a rule cites while
  the rule itself never does. The message names no directory, because the
  same gate runs in the repositories that reuse the harness: it says "that
  surface's rule file, which AGENTS.md points to by reference".
- **`project_doc_max_bytes` re-measured on real Codex, 2026-08-25.**
  We debated the 32,768-byte limit four times before measuring it locally.
  Measured with
  `codex debug prompt-input` on **codex-cli 0.147.0-alpha.6.5** (ADR-0003's
  original figure came from 0.145.0-alpha.18), against a scratch repo holding a
  50,002-byte probe doc:

  | `-c project_doc_max_bytes` | injected block                                    |
  | -------------------------- | ------------------------------------------------- |
  | default (unset)            | 33,438 B                                          |
  | 32768                      | 33,438 B — identical to the default               |
  | 32767                      | 33,437 B                                          |
  | 33000                      | 33,670 B (= +232, matching the delta from 32,768) |

  The default is **32,768**, unchanged. Two semantics came with it. The limit
  binds the **repository `AGENTS.md`'s own bytes**: at `=24557` this repo's root
  passed whole, at `=24556` it lost exactly one byte, at `=20000` it was cut to
  20,000 — so the gate measures the right quantity. And the machine-local
  `~/.codex/AGENTS.md` (430 B on the measuring machine) plus Codex's header and
  `<INSTRUCTIONS>` wrapper ride OUTSIDE the limit (+569 B here), so they never
  eat into the budget. The 75% coefficient therefore stands on correct
  arithmetic; what the remaining 8,192 bytes buy is not truncation insurance —
  the gate is fail-closed, so truncation cannot occur — but the standing cost of
  context injected into every agent turn. Re-open the coefficient only with a
  measurement of THAT, not of the denominator.

- **Editing principle (what keeps the root under budget):** a bullet is
  "rule + a one-line why + an ADR pointer". History and the evidence behind an
  edge case live in the cited ADR, not the root. A recovery procedure is a
  rule to follow, so it lives in the skill or the rule file that holds that
  task's rules. A rule enforced by a
  machine gate (`pnpm dates:check`, `pnpm specs:check`, …) shrinks to
  "rule + gate name" — the gate stops a violation and names the fix, so the
  long-form why is consultation material, not point-of-use material. Only an
  ungated rule (`.env` is maintainer-owned, never npm/yarn, the legal
  posture) keeps its why in prose: for those, the prose is the only guard,
  and stripping the rationale invites an agent to "improve" the rule away.
  The budget's purpose is placement — content at the right layer — not
  thinness for its own sake.
- **Loop engineering:** a task runner (`justfile`, wrapping `pnpm`/`turbo`) is
  the standard interface, and lifecycle hooks enforce it — format on write,
  lint + type-check on stop. The hooks are authored once, in the `harness/`
  apm package: `apm install` writes them into `.claude/settings.json` and
  `.codex/hooks.json` (ADR-0053). CI runs the same checks.

## Revision note (2026-07-19)

Codex 0.145.0-alpha.18 truncates AGENTS.md at `project_doc_max_bytes`
(default 32,768 bytes). The root had grown to 39,828 bytes, so §Tooling &
parallel work was cut off ~1.8KB in and §Specs / §Execution loop /
§Boundaries for autonomous agents never reached the model at all — silently.
§Conventions (~29KB, 73% of the file) grows monotonically with every domain
choke point, so reordering could not fix it structurally. The split moved the
17 domain-invariant bullets verbatim into `docs/domain-conventions.md`
(root now ~18KB) and made the budget a hard CI gate.

## Consequences

Agents run `pnpm lint|typecheck|test|build` after every change and self-heal
before opening a PR. Instruction drift is avoided by keeping one canonical
root plus two explicitly referenced canonical subdocs; hook drift the same
way — one authored declaration, generated projections. CI reports the file
size on every run. It fails when the root file reaches or exceeds its
budget, before a runtime can silently truncate it.
