# 0153 — String ceilings are boundary zod max rules with keystone DB CHECKs, never a blanket TEXT-to-VARCHAR migration

Status: Accepted (2026-08-06)

## Context

The schema layer stores free text as Postgres TEXT throughout, and most write
boundaries accepted strings of unlimited length — the self-introduction field
shipped as a literally unbounded input before its ceiling was retrofitted.
Unbounded strings are a real liability: storage and index bloat, prompt-budget
blowups when profile text is projected into LLM contexts, and UI states no
design accounts for. Postgres itself offers no reason to change column types:
TEXT and VARCHAR(n) have identical performance and storage (the documentation
says so explicitly), so a blanket TEXT→VARCHAR migration would buy only ALTER
churn and operational rigidity.

The canonical read contracts (candidate profile, job posting) are frozen
additive-only within a major version: tightening them with `.max()` would break
the promise that stored documents always read back. The write-boundary variant
schema (`candidateProfileWriteSchema`) already established the answer: ceilings
live in a write-only refinement, never the read contract.

## Decision

String length is bounded at the **boundary**, with the database as a thin
backstop at keystone columns only:

1. **Boundary zod max is mandatory.** Every `z.string()` / `z.email()` /
   `z.url()` that accepts user, AI, or import input carries a `.max()` (or a
   write-schema table rule). Defaults come from the shared tiers in
   `@matchwire/schema` (`string-limits.ts`): SHORT 256 (one-line values),
   MEDIUM 1_000 (notes and bullet items), LONG 10_000 (message bodies),
   EMAIL 254 (RFC 5321 practical ceiling), URL 2_048 (de-facto interop
   ceiling). A field that cannot fit a tier gets its own `<FIELD>_MAX_LENGTH`
   constant with a docblock stating why (e.g. resume entry prose and the job
   description). All values are engineering ceilings, never UX copy — they
   surface only inside length-error messages.
2. **Frozen read contracts stay frozen.** Ceilings on contract documents ride
   the write-boundary variant schemas (`candidateProfileWriteSchema`,
   `jobPostingWriteSchema`), driven by exported path→ceiling tables so
   validation and error copy share one source. Folding `maxLength` into the
   read contracts is deferred to the next contract major.
3. **DB CHECK at keystone columns only.** Format-shaped identity columns
   (email, ISO currency codes, BCP 47 locales, IANA time zones) get
   `char_length` CHECK constraints as a defense-in-depth backstop. Free-text
   columns get none — the rule for them lives in the application boundary, and CHECKs are cheap
   to add or drop later where a VARCHAR retype is not.
4. **AI output is regenerated, never truncated.** Generation lanes weave the
   target field's ceiling (from the shared constants) into their prompts; an
   over-ceiling output triggers at most one stricter regeneration, then that
   lane's failure path (null draft, error response, per-field drop for import
   extraction). Silent clamping destroys data invisibly and is banned. A
   generation cap must never exceed the destination boundary's cap.
5. **A ratcheted guard keeps it true.** `pnpm strings:check` scans boundary
   directories for `z.string()`/`z.email()`/`z.url()` without a same-statement
   `.max()`; escapes require `// unbounded-string: <reason>` and existing debt
   is frozen in a shrink-only count baseline.

## Alternatives considered

- **Blanket TEXT→VARCHAR(n)** — no performance or storage difference in
  Postgres; a repo-wide ALTER sweep plus permanent friction on every future
  ceiling change, without catching anything the boundary does not. Rejected.
- **`.max()` on the canonical read schemas** — violates the additive-only
  contract freeze; stored longer documents would stop parsing. Rejected in
  favor of write-boundary variants.
- **Accepting truncation of over-ceiling AI/import output** — silently
  destroys user data where nobody can see it; a shorter regeneration or an
  explicit per-field failure is always more honest. Rejected.
- **VARCHAR(n) on the keystone columns instead of CHECK** — equivalent
  enforcement but a type change with heavier ALTER/schema churn; CHECK adds
  and drops cleanly. Rejected.
- **AST-based lint for the guard** — a parser dependency for what a scoped
  regex plus annotation escape already enforces; the house guard pattern
  (dates, design tokens) is dependency-free scripts. Rejected.

## Consequences

- New boundary strings must state a ceiling or carry an annotated reason —
  the guard fails the build otherwise; pre-existing unbounded boundaries only
  ratchet down.
- Ceiling values have one home per field; error copy, prompts, and validation
  cannot drift apart.
- Legacy over-ceiling documents keep reading back; they shrink only when the
  owner next edits the field through a write boundary.
- Review gains a standing item: boundary strings without ceilings, and any
  truncation of model output, are findings.
