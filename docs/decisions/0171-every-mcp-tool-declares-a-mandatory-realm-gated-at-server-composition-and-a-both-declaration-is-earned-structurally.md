# 0171 — Every MCP tool declares a mandatory realm gated at server composition and a both declaration is earned structurally

Status: Accepted (2026-08-14, revised 2026-12-26)

## Context

ADR-0170 put a mandatory `realm` on the resolved credential, decided by the
resolution path and orthogonal to persona binding, and stopped there: it made
the caller's face KNOWABLE without deciding what the tool surface does with it.
The tool registry is one flat census (ADR-0073) registered by one loop, so a
credential of either realm was offered every tool, and the only guards standing
between a candidate-realm token and an employer-subject tool were scope — whose
vocabulary is deliberately shared across realms (ADR-0105) and whose
candidate-grantable set includes categories that employer tools also use — and
persona binding, which asks WHO the caller acts as, never WHICH FACE.

That gap had teeth when this record was written. A candidate credential then
carried the id of a real employer organization, which the server took from the
person's history with companies on every request. An employer-subject handler
that narrowed on `viewer.organizationId` therefore narrowed to a real
organization for a candidate caller, and read it. ADR-0073 has since removed
that derivation: a candidate credential carries no organization, and the type
of the resolved caller forces a read that narrows on an organization to go
through `employerViewer`, which refuses a caller without one. The gate stays
for the reason of the paragraph above: scope and persona binding do not say
which face.

Realm is also the second per-instance input to server composition. Edition, the
first (ADR-0131), is a process constant, which is what let the `tools/list` memo
be a single process-wide slot; a realm-dependent listing invalidates that
justification, so the memo's key is a precondition of this decision rather than
a consequence of it.

## Decision

**Every tool declares `realm`, and the declaration is mandatory.** `ToolBase`
carries `realm: "candidate" | "employer" | "both"` with no default and no
optionality, so a tool that names no face does not compile: an undeclared realm
would mean "serve both faces", which is the direction of the defect. A default
that is silently wrong on one side is the failure mode ADR-0170 already
rejected on the credential side.

**The composition root gates; the call wrapper does not.** The registration loop
in `createMcpServer` skips a tool whose declared realm does not admit the
credential's realm — core registry and edition bundle alike, and the same
posture as a bundle a community process never registers (ADR-0131).
An unregistered tool is not listed, and a call to its name yields the protocol's
ordinary unknown-tool answer, byte-indistinguishable from a name that never
existed. No second guard is added at call time: a refusal there would emit
different text than the unknown-tool answer and so would defeat the very
indistinguishability the skip buys — the shape ADR-0131 already rejected as
"register always, refuse in community". The one break in that equivalence is a
realm that registers ZERO tools, because the SDK then installs no `tools/call`
handler at all and the transport answers with a JSON-RPC method-not-found rather
than an ordinary result; the census test pins both realms above zero.

**The prompt menu is a name the realm decides, too.** The prompts a client
shows as a menu are written in one face's first person and name that face's
tools, so the composition root registers them by the credential's realm exactly
as it does a tool: a prompt is served only where every tool it names is listed.
The menu today is the job-seeker's, so a candidate-realm server registers it and
an employer-realm server registers no prompt at all. Zero is the intended shape
here, unlike for tools: the SDK then declares no `prompts` capability and
answers `prompts/list` and `prompts/get` with method-not-found, which is how a
client reads a server that has no menu — the same answer a tools-only server
gives. Persona binding and seat are not read for it; a menu for the employer
face is an addition to that face, not a change to this rule.

**Two gates, two moments, no overlap.** Composition-time gates decide whether a
NAME exists for this server: edition and realm. Call-time gates decide whether
THIS CALL may proceed on a name that exists: scope and persona binding.
Each remains the single enforcement point for its own question, and neither
re-checks the other's.

The call-time scope gate reads its REQUIRED MEMBER from the tool alone:
`requiredScopeForTool(tool)` is the tool's one scope category × its verb, the
same on every face the tool serves. Two faces that must bill different
categories are two tools. The messaging domain's two categories,
`conversation` and `thread`, are each billed by tools of one face: the person's
own chats by candidate tools, the company's inbox by employer tools. The realm
decides whether the name exists at all; the scope only decides what an admitted
call must hold.

**`"both"` is earned, not asserted.** A tool may declare `"both"` only when it
structurally satisfies one of two rules:

- **(A) realm-independent** — the result depends on neither the caller's
  organization nor the caller's person. Shared-market and global reference data
  (ADR-0070); the organization may still be used to attribute an exposure
  record.
- **(B) explicit realm fork** — the handler branches on the credential's realm,
  so that each face is narrowed to its own subject. Both arms carry tests.

A claim of "common to both" satisfies neither. A tool reachable from both faces
whose arms are not each narrowed to that face's own subject cannot declare
`"both"`; the correct repair is to add the fork and enter through (B). The
declarations and each `"both"` tool's entry rule are pinned in a census test
against the registry, so a new tool that skips classification, or a `"both"` that
arrives without a rule, fails.

**The tools over a person's own interest list, chats, selection records,
interview slots, whole document and saved conditions are the candidate's
alone.** A
company's representative holds exactly what its staff member can do
(`docs/product-canon.md` §2), and no staff member answers a chat, takes an
interview slot, says whether to go on or withdraws from a selection as the
candidate, or reads the candidate's own list of any of them. So these nine
(`list_person_interests`, `list_conversations`, `get_conversation`,
`reply_to_conversation`, `list_selections`, `get_selection`,
`respond_interview_slot`, `record_interview_intent`, `withdraw_from_selection`)
declare `"candidate"`, and the company reads and moves its side of the same
records with tools of its own. So do the three reads that name a person to
read their document or the frame of their saved conditions
(`get_candidate_profile`, `count_jobs_in_frame`, `list_jobs_in_frame`): an
employer learns of a candidate only through a match to its own posting or an
interest the candidate sent (`docs/product-canon.md` §6), and meets the people
who surfaced that way on the ADR-0134 lists, whose rows carry the consent
fold's answer (ADR-0200); a read that takes any person's id and answers with
that person's whole document or saved conditions would skip that. Narrowing each such
tool to the caller's organization would satisfy rule (B) and still be wrong:
the fork answers whose rows are read, not who may act, and for the three
reads, not who the employer may meet. No tool on the employer face requires a
bound person (`binding: "required"`, ADR-0105), and a census test holds that
face to none.

**A tool whose face is an input field guards the arm, not the name.** Three
tools choose their face from an argument rather than from the tool: `match` by
which of `personId` / `jobId` was supplied, `express_interest` and
`annotate_interest` by `direction`. Each has a real arm on either face, so the
tool is declared `"both"` and stays listed for both realms, while each ARM
serves its own realm alone: a credential that asks for the other realm's arm is
refused inside the handler (`realm_arm_mismatch`), before any stored record is
read for it. The guard works in both directions, and one rule carries both: who
acts. The employer arms act as the organization — its decline, its private
mark, the candidates for its own job — and none of that is a candidate's to do.
The candidate arms act as the person — their Express interest, their private mark, the
market ranked for them — and a company's representative does nothing its staff
member cannot do (`docs/product-canon.md` §2), whether its key is bound to a
staff member or to nobody. The employer's proposal is not an arm of any of the
three: `propose_jobs` is its own verb and declares the employer realm alone, so
it takes the composition gate. This is not a hole in the paragraph above:
the refusal is of an INPUT the caller supplied and consults no stored data, so
it cannot answer a question about rows the caller could not otherwise see. Names
disappear only at composition; inputs are refused in band. A tool that has only
the person's arm is not input-faced: `recommend_jobs` gives the answer of
`match`'s `personId` and declares `"candidate"`.

**A bearer REST mirror of a gated tool carries the same gate.** The REST routes
(the EE edition's, served from the HTTP route bundle) resolve credentials
through the same seam, so a face closed on the tool and left
open on its mirror is not closed. Where a mirror exposes an arm the tool refuses,
it refuses too, with 403 and the same `forbidden` payload the tool returns — the
existing rule that the mirrors enforce the same scopes, extended to the axis
scopes cannot express. Composition-time skipping has no REST analogue (a route is
not a registry entry), so a mirror of a whole-tool realm gate would be an absence
of a route, not a refusal.

## Alternatives considered

- **Optional `realm`, undeclared meaning both** — the omission case is the
  permissive one, so a forgotten declaration silently reproduces the defect on
  a new axis.
- **Express the realm in the scope vocabulary** (candidate/employer × read/write)
  — rejected earlier for being too coarse for direction-independent verbs, and
  scope alone cannot confine a face while its vocabulary is shared across realms
  by contract. What stays rejected is the GENERAL form: realm PREFIXES that
  fork every shared verb into per-face duplicates. The 2026-08-23 ruling
  admits a narrow exception where the two faces ALREADY speak
  different nouns: the messaging domain's category is split per face
  (candidate `conversation` / employer `thread`), each billed by that face's
  own tools — no shared verb is duplicated, and no other category may take
  this shape without the same pre-existing noun asymmetry. "Scope alone
  cannot confine a face" remains true: the registration gate is still the
  enforcement, and the split only ADDS a mint-ceiling defence — a candidate
  consent can no longer spell the employer face's category at all.
- **Register everything and refuse by realm at call time** — the refusal's text
  differs from the unknown-tool text, so the tool's existence becomes
  observable; this is the shape ADR-0131 rejected for the edition gate.
- **Separate per-realm registries** — splits the single-source census
  (ADR-0073); every registry-wide sweep would need a second walk, for a filter
  one predicate expresses.
- **Declare `match` `"employer"` outright**, since `recommend_jobs` gives the
  person the same answer — takes a published call away from every candidate
  connection, for a separation the arm guard already makes.
- **Guard the employer arm only** — the rule is who acts, and it holds on both
  faces: a company's credential reaches what its staff member can do, which is
  the employer arm alone.
- **Fold the proposal into a direction-faced interest verb declared `"both"`
  with no arm guard** — leaves a WRITE path open: the employer face of such a
  verb records the proposal as the organization and cascades into mutual
  detection, chat opening, and notifications, and a candidate credential could
  reach it. A boundary that reports itself closed while a write survives is
  worse than an open one; the proposal is its own employer-realm verb, so its
  name is absent from a candidate server.
- **Retire the `tools/list` memo instead of keying it** — the SDK re-converts
  every tool's schema to JSON Schema on each listing, and the HTTP face builds a
  server per request, so the cost is real; the memo already accepts an injected
  cache, and keying it touches nothing inside.

## Consequences

- Adding a tool now forces a face to be named at the definition, and the census
  test forces an unclassified tool or an unjustified `"both"` to be resolved
  before it can ship.
- The `tools/list` memo is keyed by realm, so an instance can only ever serve
  its own realm's listing; `createMcpServer` is the sole place the key is
  chosen.
- Registration-time skipping means test harnesses that register the registry
  directly keep seeing every tool — the census stays whole, and a harness that
  wants the gate exercises it through the composition root.
- Realm is not propagated into the shared viewer contract; it stays on the
  credential and is read at the composition root and at the forks that need it.
- The employer arm of a `"both"` tool that carries no organization predicate is
  broad by construction rather than by realm; those cases are recorded on their
  own terms and are not closed by this gate.
