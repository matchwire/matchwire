# 0071 — Per-checkout deterministic dev ports

Status: Accepted (2026-07-02); amended 2026-10-28 — a plain clone named
`core-checkout` (the public checkout inside a private-tree worktree) derives
its pair the way a linked worktree does; only a checkout that is neither keeps
the defaults

## Context

Each builder works in its own git worktree (0058), and each checkout runs its own
`just dev` (0055). With fixed dev ports, a second checkout either collides or
silently reuses the _other_ checkout's server — verification (0057) then
exercises the wrong code. Some dev servers auto-bump to a free port, which
avoids the crash but not the ambiguity: the harness can no longer predict where
a given checkout listens. Others refuse to start on a taken port, and the
checkout is then left without that server, or without its whole `just dev`.
The product MCP endpoint is HTTP-mounted on the backend origin (0048), so its
address must follow the backend's.

## Decision

Dev ports are a pure function of the checkout, resolved by `scripts/dev-ports.mjs`:
the main checkout keeps the canonical defaults, and a linked worktree derives a
stable web/backend pair from its path — as does a plain clone whose directory
is named exactly `core-checkout`, the public checkout an EE worktree carries
under that name (the name the private tree's `scripts/e2e-lane.mjs` fixes;
`just core-checkout` creates it, 0248), so it never shares `5173` / `8080`
with the public main checkout on the same machine. The docs dev server follows
the same rule: `3000` where the defaults are kept, and the web port plus 5000
where the pair is derived — a band of its own (`20000`–`24998`), read off the
web port, so the pair's formula does not change. `just dev` injects the ports
via namespaced variables (`MW_WEB_PORT`, `MW_BACKEND_PORT`, `MW_DOCS_PORT` —
generic `PORT` is avoided because unrelated dev servers also honor it), and
`just urls` prints the resulting web / backend / MCP / docs addresses as the
discovery interface for humans and agents (`verify`, e2e reuse). The MCP
endpoint deliberately gets no port of its own: it stays mounted at `/mcp` on
the backend origin and follows it — the same shape n8n and FastMCP-style apps
use — and the stdio entrypoint (0014) remains port-free.

The three `justfile` variables `web_port`, `backend_port` and `docs_port` can
be set for one invocation, as `just web_port=35173 dev` does or with `--set`.
An override changes only the variable it names. `just dev` gives the values it
resolved both to the servers and to the addresses it prints before it starts
them, by naming all three on its nested `just urls` call. A separate
`just urls` cannot see the ports of a running `just dev`: it prints the
checkout's own ports unless it is given the same overrides.

## Alternatives considered

- Rely on auto-bump (Vite/Next default) — no collisions, but nondeterministic:
  agents and e2e reuse cannot know which running server belongs to which
  checkout.
- Per-worktree `.env` written at worktree creation — works but adds mutable
  state that drifts; a pure function of the path needs no provisioning step.
- Hostname-based routing via a local reverse proxy — solves a fleet-of-services
  problem we do not have; heavy for a handful of worktrees.
- A separate port for the MCP endpoint — one more thing to derive, announce,
  and keep in sync for zero benefit over path-mounting on the backend origin.
- Leave the docs dev server on one fixed port and let `just dev` carry on
  without it when the port is taken — the checkout then has no docs server of
  its own, and the fixed address shows a sibling's pages.
- Make `urls` a dependency of `dev` instead of passing the three values to a
  nested call — one `just` process would resolve the variables once, but a
  dependency runs before the recipe's body, so the addresses would be printed
  before the refusal of a stale EE connection and before the migrations, unless
  both of those moved into dependencies as well.

## Consequences

- Any number of worktrees run `just dev` side by side; each is independently
  verifiable, and `just urls` is the single answer to "where is this checkout?".
- e2e reuse (`reuseExistingServer`) binds to this checkout's port, never a
  sibling's.
- Derived pairs live in a reserved range, so a hash collision between two
  worktree paths is possible but rare; `just urls` makes it visible when it
  happens. The docs port collides exactly when the web port does.
- A dev server whose derived port is taken is refused and says so; it never
  moves to another port. The port belongs to the checkout, so a taken one is a
  fault to see, not to route around.
- Infra containers (0055) stay shared across checkouts and are unaffected.
- A dev server is stopped only by the PID that listens on its port (`verify`
  step 1). A name match and a PID read from the port's connections are not
  that server: on 2026-09-29 one stopped the maintainer's browser helper, and
  on 2026-11-13 one stopped Docker and desktop app helpers, which cut the MCP
  connections.
