# 0225 — Registry keys share one table-name form — public bare, other schemas qualified, normalised by one function

Status: Accepted (2026-09-05)

## Context

`packages/db` keeps several registries keyed by SQL table name, and every one
of them is a gate: the erasure classification (ADR-0092), the choke-write
owner registry (ADR-0101), the capture-partition registry, the test harness's
truncation list, the tenancy walk's person-owned list, and the `.tbls.yml`
viewpoints (ADR-0166). Each gate proves its registry against the schema
inventory by IDENTITY — the key set must equal the table set — so a key that is
spelled in a different form from the inventory reads as "table missing" and
"stale key" at once, and the diagnosis lands on the wrong layer.

A census of the registries found the spelling had drifted into two forms. Most
keyed on the inventory's own form — a `public` table by its bare name, any other
schema as `schema.table` — and derived that form independently, each with its
own copy of the same ternary. One registry keyed every table with a `public.`
prefix and normalised the schema catalogue with a string replace before
comparing. Nothing pinned which form a new registry should take, so the next
registry would have picked by imitation of whichever file was open.

## Decision

**One form, one function.** A registry key is the form `listSchemaTables()`
emits: a `public` table is its bare name; a table in any other schema is
`schema.table`. A single function, `qualifiedTableName`, is the only place that
form is produced — it accepts every spelling a caller can hold (bare, name plus
schema, already-qualified) and folds them onto the same string, and it refuses a
qualified name whose schema contradicts the schema argument instead of
resolving the contradiction silently.

**The form is a fixed point, and the fixed point is a gate.** A well-formed key
satisfies `qualifiedTableName(key) === key`. A DB-free test holds every
table-keyed registry to that equation, separately from each registry's own
identity check, so a misspelt key fails as "misspelt" rather than as "missing".

**The one exception is external, and normalised at the boundary.** tbls
requires `schema.table` in `.tbls.yml`, including `public.`; that file keeps
the tool's form, and the gate that reads it normalises through the same
function before comparing. The exception is a property of the tool, not a
second convention.

## Alternatives considered

- **Always `schema.table`, `public.` included** — the form the tenancy walk
  held. Uniform on paper, but the inventory function, the identifier matcher
  for migration SQL, the export-name reflection, and the account-close sweep
  all already read the bare form, and drizzle-kit itself omits `public` in the
  SQL it generates. Choosing this form rewrites the majority to match the
  minority. Rejected.
- **No rule; let each registry normalise on read** — what existed. Every
  registry then carries its own copy of the normalisation and the copies
  drift; the census that motivated this ADR is the evidence. Rejected.
- **A sentence in the conventions document, no ADR** — records the form but
  not why the other form lost, and a cross-registry decision has no other
  durable home. Rejected.

## Consequences

- A new table-keyed registry has one form to take and one function to reach
  for; the fixed-point gate catches the other form at the PR.
- The three copies of the derivation collapse into one call, and the tenancy
  walk compares against the same spelling as every other registry — the
  global carve-outs it consults no longer need a string replace to line up.
- `.tbls.yml` stays in the tool's form; its gate is the one reader that
  normalises, and it says so where it does.
- A registry that keys on something other than a table name (a column, a
  partition) is outside this decision.
