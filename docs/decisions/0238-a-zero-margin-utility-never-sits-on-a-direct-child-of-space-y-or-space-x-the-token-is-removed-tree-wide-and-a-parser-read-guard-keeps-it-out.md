# 0238 — A zero-margin utility never sits on a direct child of space-y or space-x — the token is removed tree-wide and a parser-read guard keeps it out

Status: Accepted (2026-09-19)

## Context

The web app writes vertical rhythm with Tailwind's `space-y-N` on a parent.
Tailwind v4 renders that utility as
`:where(& > :not(:last-child)) { margin-block-end: … }`. `:where()` carries no
specificity, so any margin utility on a direct child — `m-0` in particular,
which the app's markup wrote on nearly every `<p>`, `<h2>`, `<ul>` and
`<fieldset>` as a reflex — outranks the parent's rule inside the same
`@layer utilities`, and the gap the parent asked for collapses to 0px.

Under the app's stylesheet that reflex buys nothing on its own: preflight
already sets `margin: 0` on every element in `@layer base`, and the base
layer adds no element margins of its own. So a zero-margin utility on a child
is either a no-op (outside any `space-*`) or a cancellation of the parent's
gap (inside one) — it never expresses an intent of its own.

A cross-cutting audit measured the symptom on a handful of surfaces (section
headings sitting flush on their lists, a list's last row touching the pager
below it, fact rows of a card stuck together) and estimated the class by a
line-distance heuristic. Walking the JSX with the TypeScript parser — the only
reader that knows which element is a DIRECT child of which — found the class
to be a third larger than the estimate, spread over both realms, settings
modals, decision cards, chat rooms and billing alike, and reproduced in three
recurring shapes: `section.space-y-3 > h2.m-0 + p.m-0`, `section.space-y-3 >
ul.m-0 + CursorPager`, and `div.space-y-1 > p.m-0 × n`. Every one of them was
written with the parent's gap as the intent and shipped with 0px.

## Decision

1. **The rule is one sentence with no position clause.** A direct JSX child of
   a `space-y-*` element never carries `m-0`, `my-0` or `mb-0`; a direct child
   of `space-x-*` never carries `m-0`, `mx-0` or `mr-0`. Whether the child is
   currently the last one, or the next sibling happens to carry its own
   `mt-*`, is not part of the rule — conditional rendering and `map` branches
   reorder siblings, and a rule that is true for one seed is not a rule. A
   child that wants a different gap from its parent's says so with its own
   non-zero `mb-*`/`mt-*`; a child that wants the parent's gap says nothing.
   The canon line lives in `docs/design/README.md` §10.
2. **The repair is the deletion of the token, tree-wide, in one change.** The
   zero-margin utility is removed from every direct child the rule names —
   elements, the branches of conditionals and `map` callbacks, shared class
   constants, and the root element of a component placed as such a child.
   Because preflight already holds margin 0, removing the token changes the
   rendering only where the parent's gap had been cancelled; every other
   consumer of the same constant or component draws exactly as before. The
   spacing VALUES are untouched — the parent's `N` is simply drawn as written.
3. **A standing guard, read by the language's own parser, keeps the tree at
   zero.** `pnpm space-y:check` (`scripts/check-space-y-children.mjs`, in the
   `check` chain and in CI beside the design-token guard) enumerates the app
   source by a standing walk of the tree, reads each file through the shared
   TypeScript reader (ADR-0190), and reports every direct child of a `space-*`
   element whose resolved class list carries the axis's zero-margin token. It
   resolves a string-literal `className`, the literal parts of a template,
   every string inside a `className={…}` expression, a module-level string
   constant of the same file, an exported string constant reached through a
   relative import, and the root the child component returns — a fragment root
   contributing each element it renders. It carries no allowlist and no
   ratchet: the tree was made clean in the same change that placed it, so the
   only accepted count is zero.
4. **The guard's reach is declared, and the declaration is pinned.** A child it
   cannot resolve — a component that returns no JSX element (a tree built
   through a hook or a variable), a component that takes its root class from
   props, a component reached through a non-relative specifier, the dynamic
   parts of a template — is not counted. That set is written at the top of the
   script and each row is a test fixture, so a green verdict reads as "zero
   findings within the declared reach", never as "zero occurrences". A hit
   inside that set is repaired by hand when a reading finds it, as three were
   in the founding change.
5. **The proof of the rendering lives in the browser lane.** Unit tests carry
   no stylesheet, so the acceptance that the parent's gap is drawn is a
   computed-style assertion (`margin-block-end` equal to the parent's value)
   in the end-to-end specs of representative surfaces, and the visual
   baselines of every surface the deletion reaches are re-harvested.

## Alternatives considered

- **Replace `space-y-*` with `flex flex-col gap-*` everywhere.** `gap` ignores
  child margins, so the mechanism would be gone for good. But a flex column
  stretches inline children (`<a>`, `<button>`, chips) to full width unless
  each parent adds `self-start`, block-flow margin collapsing (a gap of
  `max(mb, mt)`) becomes addition under flex and moves every child that has
  its own margin, and the change touches every `space-y` parent rather than
  the cancelled ones — three times the surfaces to judge, for a uniformity
  the canon never asked for. Rejected.
- **Retire `m-0` from the app entirely and guard by spelling.** The simplest
  rule and the cheapest guard (one token in the design-token regex), and it
  stays a candidate for a later hygiene pass. Rejected here because most
  occurrences sit outside any `space-*`, where the deletion is invisible, and
  a change whose diff is mostly invisible is a change nobody can review.
- **A regex rule in the design-token guard ("`m-0` within N lines of
  `space-y`").** Parent and child are a JSX structure; a line window is the
  heuristic whose undercount motivated the recount. ADR-0190 already settles
  that a formal language is read by its own parser.
- **A ratcheted guard with a baseline file, merging the repair realm by
  realm.** Would buy a smaller first diff at the price of a baseline that
  exists only to be deleted, a `--update-baseline` path to maintain, and two
  visual harvests instead of one. The repair is a one-token deletion with no
  per-surface judgement, so the split has nothing to protect.
- **Repair without a guard.** The `m-0` reflex remains in the fingers of
  everyone who writes a `<p>`; the next `space-y` parent would reintroduce the
  class within days.

## Consequences

- Every `space-y-*` / `space-x-*` gap in the app is drawn as written, and a
  new cancellation cannot merge: `pnpm space-y:check` is red on the first
  direct child that carries the token.
- The repair shipped as a two-layer stack — the deletions with their
  end-to-end pins and visual baselines below, the guard with its wiring and
  this record above — so the guard's born-clean claim is judged on the tree
  the deletions produce.
- Readers of the app source lose a habit: `m-0` is no longer written to "be
  safe". Where a component's root carries a margin it is now a statement
  about that component, not noise.
- The guard's reach is a floor. A component that builds its root outside a
  JSX return, or takes its root class from props, is not seen; a reviewer who
  places one under a `space-*` parent reads its root by hand, the way the
  founding change read the thirty-seven children outside the reach.
- A surface where the restored gap looks wider than its neighbours is a
  spacing-VALUE question for that surface's own ruling, not a reason to put
  the token back.
