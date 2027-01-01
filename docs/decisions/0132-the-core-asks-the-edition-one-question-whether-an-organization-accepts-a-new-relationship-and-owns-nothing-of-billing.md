# 0132 — The core asks the edition one question, whether an organization accepts a new relationship, and owns nothing of billing

Status: Accepted (2026-07-28)

## Context

Paid capacity for organizations is a commercial feature, and the
open-core split (ADR-0037) fixes where it may live: the AGPL core never
imports `packages/ee`, core and module attach only through the
`@matchwire/edition` slots, and the billing ruling that the core
keeps no organization billing state must stay literally greppable. The
ruling's precise scope is the core DATA layer (`packages/db`'s schema and
journal). Three facts of the core frame how a commercial module can attach
to it at all:

- **Notification kinds are one composed table.** Kinds outside a single
  table would fork channel dispatch, dedupe and the webhook kind contract. A
  kind the core itself fires is spelled in `@matchwire/schema`; a kind only
  a loaded module fires is registered by the module at boot through
  `notificationKindBundleSlot` and composed into the same table, so a
  community process has neither the word nor a row. A word leaves the core
  together with its last core fire point.
- **The mutual opening is a core capture.** A candidate and a company become
  mutual and their one chat opens in one transaction (ADR-0142); the core
  writes the `mutual_interest` outcome there and, after the commit, announces
  the opening to whatever the edition registered on
  `pairMilestoneAfterCommitSlot`. The capture is a module's input; the core
  never learns what the module makes of it.
- **The repo's inbound-webhook precedent** is the provider bounce receiver
  (ADR-0124): the body read raw by the route's own parser, env-gated 404
  while unconfigured, the signature is the authentication. A module that must
  receive calls from outside takes that posture, in a route of its own.

What the public side has to know of the paid feature is one question, the
ownership of the module's tables, and the generic bundles every module uses.

## Decision

**The core's one billing seam is a question.** Before a NEW relationship
forms, the core asks the edition whether this organization accepts one now,
through `organizationRelationshipGateSlot` (ADR-0133). The question carries
the organization, the act that would form the relationship — `"start"`, a
relationship that begins from the core's side (a candidate's discovery, the
match round, a candidate's interest, the REST mirror), or `"propose"`, the
organization proposing jobs or independent terms — and,
optionally, one job as a second axis with the places the core already keeps
on it (its unanswered match cards). The answer is `accepts: true`, or
`accepts: false` with a refusal the module wrote: a stable `reason` word and
a `message` sentence. The core carries both through verbatim and interprets
neither. A refusal of the organization may also carry one mark,
`appliesToChosenJobs`, and the mark is all the core reads of it. Without the
mark, the organization's refusal stops a proposal of a job only while the
person has not chosen that job. With the mark,
the refusal stops that answer too, unless the person and the organization are
already mutual, on a job or on agreed terms, because an answer inside a
standing relationship starts no new one. A module sets the mark when the
organization may form no new relationship at all, whoever moved first, and
its reason stays the module's own. The core asks for the act of proposing
once per proposal, inside the transaction that writes it and after the
pair's lock is taken, and hands that transaction over on the question
(ADR-0265), so a refusal that came into force during the wait for the lock is
seen.

When a candidate expresses interest, the writer asks about the posting
and its owner together under the lock. An unanswered card reserves no
place against that answer. Candidates see only that the job is paused.
For discovery and for proposals that include a job the person chose,
the caller can set `includeJobRefusals`. Either organization verdict can
carry a `jobRefusals` map keyed by job ID. A missing map adds no refusal.
Until mutual interest, the job's own refusal stops a reply to the
person's choice even if the organization refusal lacks the mark. A marked
organization refusal takes precedence. Once the pair is mutual, neither
refusal stops that reply. This keeps a single organization read per proposal.

Unregistered — community — every organization accepts every new
relationship, and the readers answer so without consulting anything. What a
registered module does when it cannot produce an answer is the module's own
rule, kept inside its implementation and never in the
core. Everything behind the question — how the module decides, what it
stores, what it sells and how — is the module's inside, recorded on the
private side with the module.

**A module's tables travel with the module's journal.** The edition
registers its journal on `migrationJournalSlot`; `packages/ee/drizzle` is
the EE module's, and not one of its tables puts a line in the core schema or
the core journal. A module's journal keeps a SEPARATE drizzle bookkeeping
table (`drizzle.__drizzle_migrations_ee`): drizzle's migrator compares one
journal's timestamps against the single latest row of one table, so two
journals sharing a table would skip each other's entries. A module's foreign
key onto a core table (`organizations`, `persons`, `jobs`) is hand-written
SQL, because the module's schema cannot import the core table it references,
and the module's journal applies after the core journal it depends on; the
worker's boot waits for the module's journal the way it waits for the
core's. The trade: these tables sit outside the core's erasure, choke and
partition registries, whose sweep universe is the core schema file, so the
module keeps its own mirrors (`packages/ee/src/schema-discipline.ts`) —
person-reference columns only in declared seats (a `persons` FK that
cascades erasure through the database, or a column declared pseudonymous:
an opaque token with no person FK), writers allowlisted per table, every
hand-written core FK present with its declared ON DELETE. What the core
registries would have enforced structurally, the biome EE-import boundary
guarantees from the other side: core code cannot even name these tables.

**Everything a module adds to a process rides the generic bundles.** An
inbound webhook is an HTTP route the module registers on
`httpRouteBundleSlot`: every item declares its `access` (`public`, or
`bearer` with a scope the core's own guard enforces before the handler), a
route that must read the exact bytes declares a raw body and gets a raw
parser of its own in place of the JSON one, no bundle route may take a path
a core route answers or one under it, and the app logs the mounted routes
with their access when it assembles. A community backend answers the module's paths as
paths that never existed. Tasks the module runs ride `workerTaskBundleSlot`,
recurring or enqueued; a reaction to a new organization is a hook on
`orgSignupAfterIssuanceSlot`, which `completeOrgSignup` runs once its
transaction has committed, fail-soft — a module never rolls back an issued
organization, and a community signup runs nothing; the module's pages, copy
and fragments are its own web routes and the core's named insertion points.
Community loads none of these bundles and is observationally identical to a
build without the module: no module key in any loader, no inbound path, no
module row in the crontab, and every organization accepts new relationships.

**`@matchwire/edition` carries no billing name.** The slot and type names
the public side exports (`packages/edition/public-names.json`) spell no
commercial word, and `scripts/ee-vocabulary-guard.mjs` watches `apps`,
`packages` and `scripts` outside `packages/ee` for the words the module
owns; a word that leaks into the core is red in CI.

## Alternatives considered

- **Billing tables in the core schema (GitLab-style single schema)** —
  reuses the core's registry infrastructure wholesale, but reintroduces the
  billing state the billing ruling removed from the core, flips its "no
  billing vocabulary in core" invariant, and needs a new "core never reads
  these" pin that the EE-side placement gets for free from the biome
  boundary. Rejected.
- **A billing slot with many methods** (a purchase surface, a summary, a
  low-remainder signal, each a method the core calls) — every method is a
  billing word on the AGPL side, and the core's pages would have had to know
  what a purchase is to render one. Rejected: the module renders its own
  pages, and the core asks one question.
- **The inbound webhook as a core route forwarding to the module** — a path
  the community backend would have to answer 404 for, a signature check the
  core would have to know the shape of, and a billing word in
  `apps/backend`. Rejected in favour of the route bundle, where the path
  exists only when the module is loaded.
- **A yes/no answer with no reason** — the core would then own the sentence
  shown to the company, a billing sentence on the AGPL side. Rejected: the
  module's reason word and sentence pass through verbatim.
- **The core tells the refusals apart by their reason word** — the core would
  have to know which of the module's words reach a job the person chose, and
  a new word would need a change of the core. Rejected: the module marks the
  refusal, and the words stay its own.
- **Asking a second question for the jobs the person chose** — two answers
  read at two moments can disagree inside one proposal, and every module
  would have to answer both. Rejected in favour of one answer with a mark.

## Consequences

- The core stays billing-free and grep-provably so; the module's discipline
  mirrors carry the registry duties the core cannot see, and a new module
  table must consciously join those mirrors.
- The core counts nothing over its captures: the `mutual_interest` outcome
  and the interview confirmation are a module's input, and what the module
  counts, whether a job has a limit of its own, and how both answer the
  relationship gate's job axis are read on the module's side, in one instant.
- The community edition runs the core journal only; a deployment with the EE
  package installed — production, and EE-equipped dev — has the root
  `db:migrate` script run the EE journal after the core one (ADR-0248,
  ADR-0249). A fresh self-host without EE never runs the EE journal and loses
  nothing.
- Selling anywhere differs from not selling only in whether the module is
  loaded and configured; every deployment without it — CI, VRT, self-hosts —
  is pixel-identical to a build that never had a commercial module.
