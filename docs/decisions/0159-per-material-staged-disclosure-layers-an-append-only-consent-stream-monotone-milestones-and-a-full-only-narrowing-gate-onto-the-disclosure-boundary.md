# 0159 — Per-material staged disclosure layers an append-only consent stream, monotone milestones, and a full-only narrowing gate onto the disclosure boundary

Status: Accepted (2026-08-08; revised 2026-09-02 — this change limits the monotone closure to an EPOCH: the sharing-end clock's closure ends one, and reach derivation windows to history after the pair's last closure; revised 2026-11-14 — inside the kind set only a row with something to hand over takes part)

## Context

A candidate's stored import originals (ADR-0154) are full-granularity documents:
files and pasted text in which the person may have written their own
name, address, or employer — as the review of search snippets found. Thus the
`basics`-omit anonymization of the whole-profile gate cannot apply and
partial masking inside a file is structurally impossible. ADR-0067 fixed the
whole-profile vocabulary (`none < anonymous < full`, append-only
`consent_records`, deny-by-default) and explicitly reserved per-claim-path
disclosure as a future **additive layer**. Letting companies see material
originals therefore needs its own consent axis — per material, per company,
with the coordinator's milestone-driven automatic opening — without
touching the reserved vocabulary, and with every access accountable from the
candidate's own pages.

## Decision

Per-material disclosure applies only to the closed stored-original kind set
`file_json_resume`, `file_document`, and `pasted_text`. The candidate alone
holds those originals, so they need a gate. A URL is a public coordinate: its
snapshot remains owner-only shelf decoration, while the coordinate crosses the
boundary only as a reviewed profile link. `url` and legacy `lapras` rows are
therefore outside every material-consent write, auto-open, summary, employer
list, and recorded-access seam. Historical append-only events remain readable.

Inside the kind set a row takes part only while it has something to hand over:
a stored original for the two file kinds, a body for a paste. The judgement
reads the row alone — never its import status, never whether storage is
reachable — and those columns are fixed at registration, so it cannot move
while the row exists. A row registered without an original (an upload refused
for its format or size, a JSON Resume read in place on a deployment with no
object store) is outside the same seams: no response policy can be set on it,
no grant or request answer names it, no milestone opens it, and no employer
read, summary or "already shared" judgement counts it as shared. Recording such a row as shared would tell both sides a material
crossed when nothing can, and would answer a later request before the person
ever saw it. Withdrawal is the one verb that still accepts it, because a share
already on record stays the person's to close — which is also why the person's
own views (the room's list, and the shelf card wherever it draws sharing) keep
showing such a share, as the record it is.

Within that boundary, per-material disclosure is the reserved additive layer,
built from four locked parts:

1. **An append-only material consent stream, separate from the
   whole-profile stream.** `material_consent_records` carries the
   candidate's three verbs — `policy_set` (one policy per material:
   `private` default, or auto-open at a milestone), `company_granted`,
   `company_withdrawn` — with the `consent_records` capture discipline
   (append-only trigger, PII-free tokens, FK-less `material_id` so history
   survives material deletion and person erasure). Current state is a pure
   permutation-invariant fold (`resolveMaterialConsentState`); writes flow
   through the ONE choke module `material-disclosure.ts` in
   `@matchwire/db`, actor = subject enforced with a typed `not_self`
   refusal before any DB access. All three verbs are the person's acts —
   setting a policy, granting a company, and withdrawing — and the person's
   own MCP-connected AI performs them under the act tier of its OAuth
   authorization, with the same reach as the /privacy pages. The open
   defaults are the coordinator's automatic openings at milestone reach,
   not a ceiling on what the AI may grant: `share_material` (ADR-0163)
   answers a material request with the ordinary grant whenever the
   credential's tier allows the act. The candidate's own disclosure-state
   reads `list_material_disclosures` / `list_material_disclosure_events`
   and the whole-profile ledger `get_disclosure_ledger` mirror
   the person's own /privacy reads, and the employer face reads
   gate-opened materials through `listDisclosedMaterialsForOrganization`
   — a read of what the gate already opened, never a consent verb.
2. **Milestones are a monotone closure over pair history within an epoch;
   their fire points are the only automatic OPENERS, and the sharing-end
   clock is the only automatic closer** (2026-09-02 revision). A pair's reach (`match` =
   mutual interest, the candidate's Express interest and the employer's proposal both
   recorded; `scheduling` = Interview scheduling, the first proposed interview slot;
   `interview_passed` = interview assessment recorded as Pass) derives from
   existence/history reads only, so selection regressions (withdrawn,
   declined, cancelled slots) never close what progress opened. The
   closure is monotone WITHIN AN EPOCH (2026-09-02 revision):
   when the sharing-end clock closes a fully ended pair, reach derivation
   (`resolveMaterialMilestone`) windows to history after that closure, so
   a post-grace reunion starts from `match` again instead of inheriting
   the ended relationship's reach. Inside an epoch, only the
   candidate's explicit withdrawal, deleting the material, or the clock
   itself (`company_withdrawn` rows stamped `end_trigger`) closes access
   — a `private` policy reset closes nothing already opened
   (non-retroactivity cuts both ways), and an explicit withdrawal
   is never overridden by a later milestone (the ADR-0109 posture:
   automation never passes over a human rejection). The milestone writers
   call the ONE recording seam (`recordMaterialAutoOpens`) inside their
   own transactions; its material arm evaluates the folded policy against
   the fired reach and appends the pair's `company_granted` row (stamped
   `grant_trigger`) plus its `opened` receipt exactly when the
   material×organization share axis is ARMED — empty, or holding a
   clock-written `company_withdrawn` as its latest event (the epoch rule above) — one condition carrying idempotence and ADR-0109 at once, since
   the person's OWN withdrawal never arms it. Future milestones join that
   seam, never a second enforcement point. The seam also carries the
   material-REQUEST evaluation (ADR-0163): reaching a milestone both
   records the policy-driven opens and evaluates the job's declared
   submission materials in the same transaction, so "the default
   answered" and "a decision is needed" can never fire from two different
   reads of the pair's state.
3. **The material gate only narrows under `full`, and reads recorded
   openings alone.** `canDiscloseMaterial` is pure and composes INSIDE the
   choke reads: below whole-profile `full` it is closed for every input (a
   company still seeing the candidate anonymously can never reach identity
   through a material), and above it opens exactly on the fold's standing
   `company_granted` — the policy and the pair's reach are never gate
   inputs (read-time policy × reach synthesis is the shape
   ADR-0214 rejects). The only generation points of an opening are the
   milestone fire points (principle 2) and the person's explicit grant;
   `setMaterialDisclosurePolicy` appends its one `policy_set` row and
   writes nothing else, so a policy change is non-retroactive in both
   directions — a loosening opens nothing toward already-reached pairs
   (ADR-0163's request grammar is their door), a narrowing closes nothing
   already opened. The visibility vocabulary itself is untouched — no
   intermediate level, no material axis inside `consent_records`.
4. **Every access is a `disclosure_events` row.** Additive
   nullable columns (`material_id`, `material_action` ∈
   `opened`/`viewed`/`downloaded`, paired by CHECK) put material opens,
   views, and downloads on the same accountability table the
   whole-profile gate uses, so the candidate's history reads one table at
   100% coverage. Thumbnails never show cross-organization (a page-1
   render IS material content and would be an unrecorded exposure); all
   access rides recorded routes.

## Alternatives considered

- **Read-time policy × milestone synthesis in the gate** (this ADR's
  original shape, replaced by recording grants when they occur) — rejected: the gate
  re-deriving "open" from policy × reach on every read made loosening a
  policy retroactively open already-reached pairs (and narrowing silently
  close recorded openings), and left the windless-request judgement on the
  same synthesis — a request to a loosened-after-reach pair auto-answered
  without the person ever deciding. The identity and contact engines
  (ADR-0200, ADR-0214) already record grants at fire points; materials now
  stand on the same side, with the continuity migration deriving
  `company_granted` rows from existing `opened` receipts so no recorded
  opening closed on the switch.
- **A mutable policy column on `profile_import_sources`** — rejected:
  consent that widens disclosure would become a mutable flag, against
  ADR-0067's "append-only consent, never a mutable flag", and the history
  page would lose the demonstrable consent trail.
- **A dedicated material-events capture table instead of
  `disclosure_events` columns** — rejected: accountability coverage would
  split across two tables; additive nullable columns keep existing writers
  untouched and the candidate-facing history a single read.
- **Recording `opened` lazily on first view** — rejected: the fact of
  opening would depend on the company's behavior and the open notification
  would lose its fire point; the milestone writer's own transaction is the
  recording seam.
- **Auto-reopening after a withdrawal at the next milestone** — rejected:
  automation must never pass over a human rejection (ADR-0109); reopening
  is an explicit grant only.
- **An intermediate visibility level for materials** — rejected: the
  level vocabulary is stored and one-way (ADR-0067); materials gate UNDER
  `full`, they do not extend the ladder.

## Consequences

- Candidates get per-material control with milestone automation, and every
  cross-organization material access is reconstructible from
  `disclosure_events` — the APPI Art. 27 consent
  posture extends to materials unchanged.
- Companies below `full` never learn a material exists; even at `full`,
  absence of the chat's materials section is indistinguishable between "no
  materials" and "not opened" (no existence oracle).
- The monotone closure means milestone reach can only grow within an
  epoch; product copy must not promise that selection regressions re-hide
  materials — the candidate's own verbs (and material deletion) close
  them, and the sharing-end clock closes the whole pair at the grace end
  .
- A second consent fold now exists beside the whole-profile one; they
  never mix, and readers must compose `canDisclose(full)` BEFORE the
  material gate — the choke reads own that composition so callers cannot
  skip it.
- URL imports have no independent staged-disclosure posture. Registering one
  immediately proposes its coordinate to the profile link review; extraction,
  owner-only snapshots, and import history remain independent. The same
  boundary holds for the request layer: URL and legacy LAPRAS rows can
  neither fulfil a material request nor enter the opening forecast — the
  request world shares this ADR's closed stored-original kind set.
- The request layer (ADR-0163) sits ON TOP of this engine as a separate
  axis: consent stays organization-scoped and this ADR's stream/gate are its
  complete authority, while `material_requests` alone carries the job
  dimension. Requests read the fold and land ordinary `company_granted`
  events through the same choke — they never add a consent verb and never
  bypass the gate.
