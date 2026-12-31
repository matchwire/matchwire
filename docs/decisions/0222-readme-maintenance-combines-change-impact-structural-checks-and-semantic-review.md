# 0222 — README maintenance combines change impact, structural checks, and semantic review

Status: Accepted (2026-09-04)

## Context

The README audit introduced a English root entrypoint, setup guides and a README
for each application and package. It also found explanations that had drifted
from executable behavior: authentication, deployment services, edition loading,
boundary projectors and tracing. Generating `llms-full.txt` from a stale README
faithfully reproduces the error; a generator drift check cannot detect it.

The existing harness has an authoritative contributor rule file, a shared
review rubric consumed by the required Claude review, a PR template and a
CI-parity `pnpm check`. None explicitly made README impact part of a code change.
ADR-0212 keeps operating rules short and in one home; ADR-0220 excludes tests
that pin instruction prose or workflow structure. The solution belongs in those
existing paths, with a small instrument for facts a program can actually check.

The guidance for READMEs and the product canon left a gap in code comments.
In a test of candidate visibility, a Japanese comment explained why a
refusal must hide both intent and preferences. A contributor who reads
English could see which fields disappeared yet miss the reason.

## Decision

The language convention in `AGENTS.md` covers repository prose and code
comments so that contributors can read the rationale wherever it appears.
Reviewers can distinguish an explanation from the spelling a test exercises,
even when the two sit on adjacent lines. A language detector would flag both.
Keeping personal translations separate gives contributors one maintained
source while allowing private review in another language.

Builders inspect README impact as part of a code/configuration change and
update the documentation that covers it in the same PR. AGENTS holds this
contributor rule. The diff is the record: the shared review rubric reads the
diff against the READMEs that describe it and blocks material contradictions
with the changed behavior. The PR body carries no impact record.

`pnpm readmes:impact --base <ref>` supplies candidates from pnpm workspace
ownership, setup-related paths and existing README links. It reads the merge-base
through the working tree, including staged, unstaged, untracked, deleted and
both sides of renamed paths. Its default HEAD base is explicitly local-only.
It neither writes README prose nor fails merely because a candidate is unchanged.
The ownership matrix and reviewer instructions in
[`docs/readme-maintenance.md`](../readme-maintenance.md) cover indirect semantic
effects which path analysis cannot prove.

`pnpm readmes:check` requires the primary README family and one README per pnpm
workspace, an H1, and existing relative local `href`/image `src` targets. It runs
in the static lane of CI's required `check` and in `pnpm check`. Markdown/GFM and embedded HTML use
their real parsers. Remote URLs, fragment identifiers, site-root links, srcset,
MDX, shell semantics and prose correctness stay outside its claim. The maintenance
guide records interpretation refusals and the limits of this mechanical check.

The new instrument and its tests are TypeScript, executed by the pinned Node
runtime and checked by `pnpm typecheck`. The existing scripts test runner also
discovers `.test.ts` and `.test.mts`, preserving the default PR lane and refusing two extensions
with the same suite name. Tests use owned temporary repositories to demonstrate
missing README/target failures, real workspace discovery and git diff coverage.
They do not pin operating prose or workflow YAML.

The existing `retired-founding-copy` test's equality check between the root
README's `## Idea` and the docs introduction's `## The idea` is retired. It failed
the reader-oriented README rewrite solely because the section moved and was
rephrased; exact prose identity is not product-canon compliance. The suite's
retired-claim sweep and its positive/negative controls remain. Primary README
presence is checked structurally, while the shared reviewer judges whether the
different entrypoints make consistent claims.

## Alternatives considered

- Require a README diff whenever source changes: causes empty edits and cannot
  establish whether the new prose is correct.
- Hash code/config inputs into README metadata: detects change, but a refreshed
  checksum can bless the same obsolete explanation.
- Make link checking the entire harness: misses valid links whose descriptions,
  defaults or authority claims changed.
- Add a scheduled rewriting agent or separate LLM review workflow: duplicates the
  existing required review and introduces another write/cost path without new
  evidence. The existing reviewer already sees both the code and documentation.
- Pin instruction sentences in tests: conflicts with ADR-0220 and tests wording
  rather than whether broken documentation is detected.
- Record the impact and its evidence in the PR body: the original form of this
  decision. Of the 388 PRs from 2026-11-27 to 2026-12-11, 337 carried the
  record, and in 30 sampled reviews the reviewer cited it 0 times. The
  record cost every PR a section that nobody read; the diff already shows the
  reviewer what changed.

## Consequences

New workspaces and broken local references fail mechanically. Developers get a
repeatable starting list.
The English root descriptions and package ownership maps are part of the same
review, with generators still responsible for their own outputs.

Semantic review remains necessary. The impact report can overselect root/setup
guides and underselect indirectly affected package documentation. It is not a
claim that every possible README consequence has been discovered. The command
does not require network access or a complete git history for structural checks;
impact analysis needs the requested base locally and fails if it cannot read it.
