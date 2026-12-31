# 0059 — pnpm catalogs for shared dependency versions (strict)

Status: Accepted (2026-07-01)

## Context

The workspace has 16 `package.json` manifests (root + `apps/*` + `packages/*`),
and every shared external dependency repeated its semver range in each one —
`typescript` and `tsup`/`vitest` in nearly every package, `zod`, `react`,
`@types/node` in several. With nothing enforcing agreement, the copies drifted:
`typescript` was `^5.7.2` in 14 manifests but `^5.9.3` in one, `react`/`react-dom`
were `^19.0.0` vs `^19.2.7`, and `@types/node` was `^22.10.2` vs `^22.20.0`.
Drift silently forks the dependency graph — two TypeScript majors-in-waiting, two
React copies with mismatched `@types` — and every "bump X everywhere" chore is a
many-file edit that agents (and Renovate groupings) can miss. ADR-0002 fixed the
package manager (pnpm) but left per-package ranges as the version source.

## Decision

Use **pnpm catalogs** as the single source of truth for shared dependency
versions, in **strict** mode:

- `pnpm-workspace.yaml` gains a `catalog:` section listing every external
  dependency used by **2+ workspace packages** (13 entries at adoption:
  `typescript`, `tsup`, `vitest`, `zod`, `react`, `react-dom`, `@types/react`,
  `@types/react-dom`, `@types/node`, the MCP SDK, `drizzle-orm`, `ai`,
  `fast-check`). Single-consumer dependencies stay in their own manifest.
  The MCP SDK is three entries, `@modelcontextprotocol/client`, `server` and
  `node`, because its second line ships one package for each role. They are
  exact versions and move together.
- Manifests reference cataloged dependencies with the `"catalog:"` protocol
  instead of a semver range. Diverged ranges were unified on the highest range
  already in use (`typescript` → `^5.9.3`, `react`/`react-dom` → `^19.2.7` with
  matching `@types`, `@types/node` → `^22.20.0`).
- `catalogMode: strict` makes the writing commands (`pnpm add`, `pnpm update`)
  **reject** a direct semver range outside the catalog's range for any cataloged
  dependency and route what they add through the catalog, so drift cannot be
  reintroduced by the command that would introduce it — the failure mode is a
  command error, not a silent fork. (`pnpm install` itself does not re-check a
  manifest's direct range against the catalog; the guard is on the writing
  side. That same routing is why Renovate must not drive `pnpm update` against
  this workspace — `docs/decisions/0228`.)
- Workspace-internal `workspace:*` links are unaffected.

## Alternatives considered

- **Status quo (per-package ranges) + review discipline** — rejected: it is what
  produced the drift; nothing machine-checks agreement across 16 manifests.
- **`overrides` in the root manifest** — rejected: overrides force-rewrite
  transitive resolution rather than declare direct-dependency intent; the
  manifests would still show stale, misleading ranges.
- **syncpack (or a bespoke lint script)** — rejected: an extra tool and CI step
  that only _detects_ mismatches; catalogs are native to pnpm (≥ 9.5), remove the
  duplication itself, and strict mode enforces at install time.
- **Default (non-strict) catalog mode** — rejected: it allows a package to
  quietly opt back into its own range, which is exactly the drift vector this
  decision closes.

## Consequences

- Bumping a shared dependency is a one-line `pnpm-workspace.yaml` edit; adding a
  dependency that a second package starts using means moving it into the catalog
  (strict mode will say so at install time).
- **Renovate keeps working**: its npm manager matches `pnpm-workspace.yaml` and
  updates catalog entries natively, emitting the depType `pnpm.catalog.<name>`
  ([Renovate npm manager docs](https://docs.renovatebot.com/modules/manager/npm/)).
  When several catalog lines are held to one version by contract, `renovate.json`
  reads them as one dependency (a regex manager gives the other lines the first
  line's name) rather than as a group: a group moves its members together for an
  ordinary update only, and a vulnerability update moves just the one line whose
  package the advisory names.
- A catalog line carries that `pnpm.catalog.<name>` depType whichever manifest
  field uses it, never `dependencies`/`devDependencies`, so a `renovate.json`
  rule keyed on those two cannot see it. A rule that lets a catalog line's
  minor update merge itself therefore names the package: the lines of the
  default catalog that only `devDependencies` fields use are listed by name in
  `renovate.json` unless another name-keyed rule there already decides them,
  and a test holds that list to the manifests. The minor of a catalog line no
  such rule names waits for a person. ADR-0006 carries the table of which update belongs
  to which class.
- The catalog is a second place to look when reading a manifest; the trade is
  deliberate (one authoritative place beats 16 agreeing ones).
- Shared dependency versions go into the catalog, never into a per-package
  range; `docs/rules/toolchain.md` states that rule for whoever changes a
  `package.json` dependency or `pnpm-workspace.yaml`. ADR-0002's package-manager
  baseline is otherwise unchanged.
