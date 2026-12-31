# 0131 — MCP tools are composed at server creation from the core registry plus the loaded edition tool bundle, and edition boot precedes every MCP entry

Status: Accepted (2026-07-27)

## Context

ADR-0037 splits the product into an AGPL core and a private Enterprise (EE)
module attached through the `@matchwire/edition` seam, and ADR-0130 placed the
market-transparency feature family on the EE side. Feature families reach
users through TWO faces — the web UI and the product MCP surface (ADR-0073's
typed `defineTool` registry) — and the UI⇄MCP pair discipline mirrors read
models onto tools. An EE-only tool therefore has to exist on one edition and
be absent on the other, and the first EE tool mirror forced the question of
WHERE such a tool is defined, WHERE the gate lives and WHAT community callers
can observe.

The bar for "absent" is the observational-equivalence discipline the UI
surfaces already follow: in community, an EE surface must be
indistinguishable from one that never existed — no upsell, no dedicated
error, no timing or vocabulary trace, no DB work.

## Decision

**The core registry is core-only; a module adds its tools as a bundle.** The
single static `productTools` registry holds every tool the AGPL core defines
and nothing else, and it remains the census that registry-wide sweeps and
direct-register test harnesses walk. A tool that exists only under an EE
module is defined on the module's side with the same `defineTool` and the
same types — `@matchwire/mcp` exports them as a public API for exactly that,
and the names the private side is written against are pinned as one — and
registered once, as an array, on `mcpToolBundleSlot` (a core asset of
`@matchwire/edition`, per ADR-0037) by the module's `register`. The core reads
the bundle through `editionTools()`. No field on a tool definition gates its
registration: the per-tool `editionSlot` field is retired, a core tool is
registered in every edition, and a bundle tool is present because its module
registered it.

**One composition point gates everything.** `createMcpServer`'s registration
loop registers the core registry and then the bundle, both through the same
`registerProductTool` wrapper and the same realm skip (ADR-0171).
`registerProductTool` itself stays unconditional; per-call wrappers never
re-check the edition. A community process registers no bundle, so a bundle
tool's name is not listed in `tools/list`, and a call to it yields the
protocol's ordinary unknown-tool error, byte-indistinguishable from a name
that never existed.

**The bundle is checked whole, before any server is composed.**
`editionTools()` refuses the whole bundle, naming the item and the reason, and
the process stops at boot — the HTTP host while it assembles its app, the
stdio entry before it constructs its server — on a name the core registry
already defines or the bundle carries twice; on an entry missing a declaration
the registration wrapper relies on (`kind`, `title`, `description`, `scope`,
`realm`, `subject`, `annotations`, `inputSchema`, `outputSchema`, `handler`);
on a schema the SDK does not register; and on a tool whose required scope on a
face it serves is not one the process grants — a core scope, or one the
module's api-scope bundle added in the same boot (ADR-0105). A half-registered
server never exists.

**Edition boot precedes every MCP entry.** Every process that constructs the
MCP server resolves the edition first: the agent-core HTTP server awaits
`loadEdition()` (with one boot log line through the shared
`formatEditionBootLog`, promoted into `@matchwire/edition` so the wording
never forks per process) before it listens, and the stdio entry awaits it
before constructing the server (no log line — stdout is the JSON-RPC wire).
`createMcpServer` itself reads the edition state at construction and
hard-errors on an undecided state, naming the boot step: a missing boot is a
deployment bug surfaced loudly, never a silent community fallback. Because
the edition is a process constant fixed at boot, every server instance in a
process registers the same bundle. Edition is not composition's only input,
however: `createMcpServer` also receives the caller's credential realm
(ADR-0170), which varies per instance, and the registration loop reads it as
the skip condition on core and bundle tools alike (ADR-0171). The `tools/list`
memo is therefore keyed by realm — one warm slot per realm, never one slot
for the whole process — so a listing computed under one realm can never be
handed to the other. Test lanes pin a decided community edition in their
setup and exercise the EE arm by explicit reset + reload with an inline
register module, using only core assets (`@matchwire/edition/testing`'s
`oneMcpTool()` is the one fake tool).

**Contract snapshots live beside their definitions.** The wire surface of
every core tool is pinned byte-for-byte under `packages/mcp/contracts/tools/`;
a tool defined outside this repository pins its surface beside its own
definition with the same `renderToolSurface`, so the two sets have one format
and each repository's own test enumerates its own definitions two-way (no
orphan file, no missing one). The English-only discovery sweep and the
wrong-door sweep over descriptions likewise run per repository, over that
repository's definitions.

**The core scope vocabulary is the same in every edition.** `CORE_API_SCOPES`
is a closed, additive-only contract carried by external credentials; a scope
category that is in it, and its membership in the core consent allowlists,
exist in every edition. A scope only a module's tool bills is the module's to
add beside the core vocabulary at boot, consent lines included (ADR-0105): a
process that loaded the module shows it in discovery and on the consent
screens, and a community process does not have the scope at all.

## Alternatives considered

- **Register always, refuse in community (forbidden/not-found response)** —
  the tool's existence itself becomes a trace (listing, error shape, timing);
  fails the observational-equivalence bar the UI gates already meet.
- **Gate inside `registerProductTool`** — every direct-register harness and
  wrapper-level test would need edition state, and the gate would run per
  call instead of once at composition; the composition root is the one place
  the surface is assembled.
- **Define the EE tool in the core registry and hide it with a per-tool
  marker** — an optional `editionSlot` on the definition, skipped at
  composition while the family's slot is unregistered. It keeps the EE tool's
  source, description and contract snapshot in the public tree, which the
  licence boundary (ADR-0037) does not allow once the EE module is its own
  repository; it makes `productTools` a mixed census every sweep has to carve
  by the marker; and it leaves the core vocabulary carrying a scope no core
  tool bills. The provenance and census checks the marker bought are answered
  per repository by each side's own contract test, and the dependency the EE
  build takes on `@matchwire/mcp` is accepted as a public API.
- **A dedicated slot per EE tool** — one feature family = one `register`;
  the UI and MCP faces of the same family light up together on one EE
  deployment because the same registration adds both, and a bundle is one
  array however many tools a family has.

## Consequences

- An EE tool mirror is declarative on the module's side: define it with
  `defineTool`, add it to the bundle, add the scope it bills to the api-scope
  bundle, pin its snapshot beside it; the composition point, the per-caller
  gates and the memo follow without new mechanism.
- Every MCP-serving process fails fast on a broken EE configuration — a
  refused bundle included — at boot, and its edition is readable from one log
  line shared with the web tier.
- Unit and integration lanes for `@matchwire/mcp` and the agent-core app
  carry a decided-edition setup; suites that assert bundle behavior boot a
  fake module explicitly, and `tools/list` memo isolation between arms is the
  test's responsibility (inject or reset the cache seam).
- The worker process joined this contract when the benchmark-subscription
  slice put the first edition read into a task body: `worker.ts`
  awaits the same `bootEdition()` before the runner starts, `@matchwire/jobs`
  carries the seam dependency plus community-pinned test lanes, and the
  core crontab is static in the community edition; an EE module's recurring
  rows join it through the worker task bundle when the worker starts.
