# 0063 — React Router v8 migration is split at the Vite 7 prerequisite

Status: Accepted (2026-07-02); retired 2026-07-26

## What was removed

The split itself: `apps/web` stayed on React Router 7.18.x under Vite 6 with
the five `future.v8_*` preparation flags turned on in `react-router.config.ts`,
until Vite 7 could arrive. The upgrade trigger fired on 2026-07-25
(GHSA-qwww-vcr4-c8h2, fixed only in react-router 8.3.0), and on 2026-07-26 one
pull request moved React Router to v8 and Vite to 7 together and deleted the
`future` block. Because the flags had already carried every behaviour
change, that pull request was a dependency and type migration.

## What picks it up

The v8 defaults carry what the flags did: middleware, split route modules, the
Vite Environment API, pass-through requests and trailing-slash-aware data
requests, so a data request uses the `.data` shape and no test may depend on
the old `/_root.data` form. Root `engines.node` is `>=22.22`, v8's floor, and
it is raised by hand in the change that needs a newer Node (0006).

## How to bring it back

There is nothing to bring back on v8. A future framework major that offers
`future.*` flags ahead of its release can take the same split: turn the flags
on one at a time on the supported line, then move the package major. The
former reasoning appears in revisions of this file before 2026-07-26.
