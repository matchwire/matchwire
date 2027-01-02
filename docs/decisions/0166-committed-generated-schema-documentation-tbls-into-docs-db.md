# 0166 — Committed, generated schema documentation: tbls into docs/db

Status: Accepted (2026-08-11)

## Context

The schema's canonical form is `packages/db/src/schema.ts` plus the migration
chain beside it. Both are precise and neither is readable: no one can see the
shape of the data from a thousands-of-lines table module and a long list of SQL
files, and the relationships between tables exist only as foreign keys scattered
across them. Parts of the schema are not in the Drizzle module at all — tables
created by hand-written SQL migrations live only in the chain.

A human or an agent arriving at a question about the data has nowhere to look
first.

## Decision

Render the schema into committed Markdown under `docs/db` with **tbls**, and gate
it in CI.

Six properties make this work:

- **Rendered from the migration chain, not from a developer's database.**
  `just db-docs` replays the migration journal into a throwaway database
  keyed per checkout, renders, and drops it. The input is therefore
  the same committed migrations everywhere, so the output is reproducible —
  including the tables that exist only as hand-written SQL.
- **The prose comes from the schema module, and is written once.** The shape
  is in the chain; the explanation of it is already in the comments above each
  table and column in `packages/db/src/schema.ts`. Drizzle has no comment
  API, so the render reads those comments out of the source and
  applies them to the throwaway database as `COMMENT ON` before tbls reads the
  catalog. Both inputs are committed source, so the output stays reproducible.
- **Read through one overview and one diagram per subject.** GitHub scales a
  diagram down to the width of the page, so a diagram of every table has text
  too small to read. `.tbls.yml` seats each table in one subject. Only `jobs`
  and `persons` repeat, where they join the other tables. The overview holds the
  ten tables that carry a hire, and `docs/db/README.md` shows it above a list of
  every table.
- **A box names the tables that it points to.** The templates in
  `packages/db/tbls` replace tbls's own. A box lists keys only, and each row
  gives the column, the table it points to and the key. A primary key that
  points to no table gives its type instead. The reader therefore
  sees a foreign key to a table in another diagram, which a line could not show.
  Lines are drawn inside one diagram only.
- **A reference that the database does not enforce is shown as one.** Records
  that outlive the row they name keep its id without a foreign key. The
  templates find these columns by name and draw a dotted line. The overview
  leaves the dotted lines out, because one of them makes it too wide to read.
- **CI gates, CI does not commit.** A step of `ci.yml`'s `db-int` job
  re-renders and fails on drift, before that job's suites, exactly as the
  `llms:check` and `agents:check` steps of `check-rest` do for their
  generated outputs. A schema change and its rendered documentation go into the same PR.

What counts as documentation of a declaration is the comment block sitting
directly above it — TSDoc or line comments, both are read. A block separated
by a blank line is the section banner above it, and a comment trailing a line
of code belongs to that line; neither is attached. Prose that should reach the
docs therefore moves up against its declaration, which is where a reader of
the module wants it anyway.

Two things must stay pinned for a byte-equality gate to be stable: tbls itself
(in `mise.toml`, at an exact patch — the renderer's formatting is part of the
output) and the rendered schema's name (in `.tbls.yml` — the throwaway database
it is read from has a per-checkout name that must not leak into the title).

Whatever is not schema is excluded: extension-owned objects that belong to the
Postgres image, Drizzle's migration bookkeeping, and the monthly partition
children whose names come from `now()` at migrate time — keeping those would
make the committed docs drift with the calendar and fail the gate on the first
of every month.

## Alternatives considered

The diagrams were compared at the width GitHub gives a page, 1012 pixels, and
text below 12 pixels counted as unreadable. The subject diagrams have text of
12.5 to 16 pixels and no line crosses another.

- **The whole schema in one diagram.** Rejected: the text is at most about
  3 pixels high in every layout that was tried.
- **tbls's own diagrams with narrower viewpoints.** Rejected: eight of nine had
  unreadable text, and a foreign key to a table in another viewpoint
  disappeared from the diagram without a trace.
- **`organizations`, `persons` and `jobs` in every diagram.** Rejected: most
  foreign keys point at these three, so their lines cover the others. Four of
  nine diagrams had unreadable text.
- **A viewer or a generator of our own.** Rejected: GitHub already draws
  Mermaid where the schema is reviewed, and tbls already takes templates.
- **A generator over the Drizzle schema module** (`drizzle-dbml-generator`, or a
  hand-written renderer over the migration snapshots): no database needed, but
  it can only see what the module declares. Tables, constraints and indexes
  introduced by hand-written SQL would be missing, and the clustering that makes
  a large schema readable would have to be built and maintained here.
- **CI regenerates and pushes the result.** Rejected: it needs a token with
  write access, it puts the diagram outside the review where the schema change
  is being judged, and it adds a second automated committer to a repository that
  deliberately has one.
- **Adding the render to `pnpm check`.** Rejected: `pnpm check` is the
  database-free contract every contributor and CI lane runs. Work that needs a
  live Postgres stays in its own lane, as the integration tests do.
- **Descriptions written into `.tbls.yml`'s `comments:` section.** Rejected: it
  is a second copy of every table and column description, in a file no one
  edits while changing a column. The copy that drifts is the one the docs
  render from, and nothing would report it.
- **`COMMENT ON` as migrations, so the production database carries the prose.**
  Rejected: documentation is not a state transition. Every wording fix would
  become a permanent entry in the chain — the chain a deploy replays and a
  reader scrolls through to learn what the DDL did — and a schema module whose
  comments are edited freely would accrete them fast. Comments are instead
  reprojected on every render, which is idempotent and leaves no history.
  The cost is that `\d+` in a real database shows nothing; the docs are where
  the schema is read, and the same reprojection can be pointed at any database
  if that ever stops being true.

## Consequences

- Changing the schema now has a second step: run `just db-docs` and commit the
  result. Forgetting it fails a PR check with that instruction.
- The rendered docs describe tables, columns, constraints, indexes and
  relations. They do **not** describe row-level security policies or functions —
  those remain readable only in the migrations, so the security posture still
  has to be reviewed there.
- Comments in the schema module are published documentation: what is written
  above a table or column shows up in `docs/db` on the next render. Notes meant
  for the next editor of the code, not for a reader of the schema, belong in a
  section banner or beside the code they are about.
- A comment naming a table or column the migration chain does not have fails
  the render; for the core module the DB-free unit lane fails earlier still,
  cross-checking those names against the tables drizzle builds. A rename cannot
  leave stale prose pointing at nothing.
- Tables created only by hand-written SQL, and better-auth's own tables, have
  no module prose and so no description. `COMMENT ON` in the migration that
  creates such a table would render the same way, if one is ever worth writing.
- A new table needs a seat in one subject of `.tbls.yml`. A new UUID column that
  refers to a table without a foreign key needs its name in both diagram
  templates. Unit tests fail without them. They cannot tell whether a text
  column holds a reference, so the author has to add that one unprompted.
- The pages of `organizations` and `persons` draw every table that points at
  them. Their text is readable, but each diagram is several screens long.
- Local rendering needs Docker and the pinned tbls. The gate itself is CI's, so
  a contributor without either is only blocked when they change the schema.
