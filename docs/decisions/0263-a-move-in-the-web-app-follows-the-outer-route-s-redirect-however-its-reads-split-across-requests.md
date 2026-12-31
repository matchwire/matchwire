# 0263 — A move in the web app follows the outer route's redirect however its reads split across requests

Status: Accepted (2026-11-25)

## Context

`apps/web` runs React Router in framework mode with SSR (ADR-0001, ADR-0063).
Several routes answer a request with a redirect: a shell's first-run gate, a
page's own account gates (two-factor setup, a forced password change, the
legal notice, sign-in), a moved URL, a missing record. When a shell and a page
inside it both redirect, the destinations differ, and the person must land on
one of them.

The framework decides that in two different places, by two different rules.

- **One request.** A document load, and a move whose routes have no
  `clientLoader`, read every loader in one request. The server's handler
  reads them all and then walks the matches from the outside in, sending the
  first redirect it meets: the outermost route's redirect wins.
- **Split requests.** In the browser, a move reads one request per route with
  a `clientLoader` and one more for the rest. The router files each route's
  result in the order its answer arrives and then follows the redirect it
  finds first when it reads that table from the end: the redirect of the
  slowest answer wins.

The two agree only while no page under a shell reads apart from it. Giving a
shell or a page its own `clientLoader` — the seat a route uses to keep its page
through a lost read (D-295) — silently moved those moves from the first rule
to the second. A new admin who had just set a password was sent to `/org`;
the staff shell redirected to the company step, the home page to the
two-factor setup, and which of the two the person reached (and so where
two-factor setup returned them) depended on which answer came back first.
Measured on a production build: with the shell's answer held back, the shell's
redirect won every time; with the page's held back, the page's; unforced, the
outcome followed whichever answer arrived last in 40 of 40 runs, and a CPU
throttled fourfold flipped 2 of 20. Across the staff shell's pages and the
account states that redirect, the shell and the page redirected to different
places in most combinations, and the one-request answer was always the
shell's.

## Decision

**A move in the browser follows the redirect the one-request rule would
pick: the outermost route's.** Every route that has children and a loader of
its own — the root, both shells and the message list — runs
`outerRedirectWins(<its own route id>)` (`apps/web/app/lib/outer-redirect.ts`)
in its `clientMiddleware`. After every route below it has answered, the
middleware looks at the results: when its own route redirected and another
route redirected too, it moves its own entry, and nothing else, to the end of
the table. In every other case it hands back the table it was given, the same
object. Client middleware is entered from the outside in and returns from the
inside out, so when several levels redirect, the outermost moves last and is
the one followed. No level needs to know the route table.

The rule covers every route with children and a loader, not only the ones
whose children read apart today: the failure appears the moment a child gains
a `clientLoader`, and it appears silently. A standing test walks the route
table and the root, loads each module with children, and is red when one with
a loader lacks the rule under its own id; the expected set turns red when
such a route is added.

The rule leans on one reading of the router: that it looks for the redirect
from the end of the results. Real-router tests drive both arrival orders, and
one of them runs without the rule and must land on the inner destination, so
a router release that reads the table another way is red there.

## Alternatives considered

- **Move the gates into server middleware** (the shell's first-run gate
  judged in the shell's middleware). Server middleware runs ahead of every
  split request, so the gates would agree; but the shell's read would run
  twice or travel through context, the division "each page owns its account
  gates, the shell only the first run" would be rebuilt, and the redirects
  that are not gates (a moved URL, a missing record) would still race.
- **Drop the shell's `clientLoader`** so a move never splits: the badge in
  the shell would lag the cards it counts, and the candidate pages with their
  own `clientLoader` would still race their shell.
- **Give every page the shell's first-run gate**: every page's loader reads
  the shell's data, and the redirects that are not gates still race.
- **Patch React Router** to pick the outermost redirect in the browser: the
  right rule in the right place, but a copy of the framework to carry and
  re-apply on every release.
- **One middleware on the root that picks the outermost redirect** from the
  whole match list: the middleware's arguments carry no match list, so it
  would read router internals.

## Consequences

- A move lands where opening its URL lands, whatever order the answers
  arrive in. One shape stays outside the rule: an outer route and a route
  inside it read in the same request while a route between them reads apart.
  When the outer route itself does not redirect, a redirect from that request
  is still handed to every route it read, the outer one included, so the
  outer route moves the inner route's redirect last and the move follows it
  instead of the middle route's. The route table has no such shape — the
  root, the one outer route whose request reaches below a route that reads
  apart, never reads again on a move — and a route with its own `clientLoader` placed
  between a parent and a child that do not have one starts by revisiting
  this record.
- A new route with children and a loader starts with the rule; the walk says
  so when it does not.
- Fetcher reads and submissions are unchanged: their results name one route.
- The rule is a no-op until two routes redirect the same move, so data,
  errors and a kept read (D-295) pass through as the router filed them.
