# 0203 — Blocked companies are added through one search-or-add field, only certain name matches bind silently, near matches become suggestions, and companies optionally declare the names they are known by

Status: Accepted (2026-08-30)

## Context

A candidate's blocked-company list ("Companies excluded from matching") must accept both
companies already registered on the platform and companies that are not
registered yet — the person is blocking a real-world employer, not a row that
happens to exist.

The starting point this design replaces was enumeration: the existing consent
pickers load every organization into a client-filtered dropdown. The
maintainer rejected that shape for this entry (2026-08-30) because it does not
scale, and specified the three requirements this ADR serves: registered
companies must be findable, finding must work at any roster size (search, not
enumeration), and a company blocked before it registers must connect to the
real company when it arrives.

Two premises frame every decision below. First, whether a company is on the
platform is public information — its postings are public and searchable — so
this surface carries no confidentiality constraint and no concealment goal.
(Earlier session-authored notes framing company search as an "existence
oracle" were never a maintainer ruling; this ADR supersedes any text that
leaned on them.) Second, the design is ruled experience-first for both sides
— the person keeping the list and the company registering itself — as one
set; implementation contracts (storage shapes, key derivation, match
internals) belong to the implementation issues, bounded by the behaviors
fixed here.

## Decision

**1. One field: type, then pick or add.** The person adds a company by typing
its name into a single field with the same interaction as skill registration:
suggestions appear as they type, drawn from registered companies and matched
against official names and declared known-names (point 4), capped at a top-N.
Picking a suggestion blocks that specific company. When nothing matches, the
same field offers adding the typed name as-is — that is a pre-registration,
not a fallback form. The person never has to know or care whether the
company is registered.

**2. The list speaks the person's words and shows connections.** Each row
keeps what the person typed (or the name they picked) as its primary text. A
row connected to a registered company shows that connection — the official
name as a quiet attribution — because there is no secret to keep and because
seeing the connection is the assurance this feature exists to give: the
person can confirm the company they fear is actually covered, and can catch
a wrong connection (delete the row and pick again). Blocking takes effect
from the moment of connection at the eligibility seam. A connected row
follows its company through renames, and a rename never lifts a block.

**3. Connections are 1:1; silence requires certainty.** An entry connects to
exactly one company. The machine connects silently only when the match is
certain — the same name up to the spelling variances of one name (corporate
form tokens, character width, whitespace; kana readings are not folded,
because corporate names have a registered spelling and folding would
over-connect). Anything less certain never connects silently: a typed name
contained in a registered name (brand inside legal name) or the reverse, and
a name that several registered companies share, surface on the person's list
as a suggestion — "Is this the company??" — which the person confirms or
dismisses, and a dismissed company is not asked about again. This
reconciliation runs at three moments: when an entry is added, when a company
registers, and when a company renames. Distances the suggestion lane cannot
reach (a nickname sharing no characters with the legal name) are accepted as
misses until observed reality argues for more.

**4. Companies optionally declare the names they are known by.** A company
may declare its brand names, common names, English spellings, and former
names — at any time, never demanded at signup (work without a motive at the
worst moment). The declared names serve every surface where a candidate
meets company names: job search, expressing interest, this blocked-company
field, and the consent picker. That breadth is the point — the company's
motive is being found by people who search the name they actually use, and
the motive only holds if declaring once works everywhere. Display always
leads with the official name, with the matched known-name as quiet
attribution, so a hit is never mistaken for a different company. The
blocked-list reconciliation is a passive consumer of the same declarations:
it uses them when present, works without them, and a company never learns
whether any block exists or connected (ADR-0117, ADR-0137).

**5. No surface enumerates all companies.** Suggestion lists are capped;
there is no screen that lists the full roster. The existing full-enumeration
pickers migrate to the search-or-add shape, and the full-listing read
(`listConsentGranteeOrganizations` and the client-filtered combobox over it)
retires when its consumers reach zero. The rationale is scale alone.

## Alternatives considered

- **Full dropdown / client-side filtering over all companies** — the
  rejected starting point; does not scale past a small roster.
- **Free text only** — the person cannot see they targeted the right
  company, and spelling variance turns their protection into silent misses.
- **Search only** — forfeits blocking an employer before it registers, the
  half of the requirement enumeration cannot serve either.
- **A name row blocking every same-named company (1:n)** — over-blocks
  unrelated companies that share a name; replaced by 1:1 plus the suggestion
  lane, where the person resolves ambiguity.
- **Fuzzy automatic connection** — 1:1 tolerates no silently wrong
  connection; everything uncertain goes through the person instead.
- **Mandatory name declaration at company signup** — forces work with no
  motive at the moment of most friction; replaced by optional declaration
  whose payoff (findability) is the company's own.
- **Hiding connections from the person** — there is no secret to keep
  (registration is public), and it forfeits the person's ability to verify
  their protection. This reverses the first draft of this ADR, which hid
  late connections on a premise this revision removes.

## Consequences

- On 2026-08-30 the maintainer made delivery order part of the design.
  The plan covered six parts, each sized for one PR and ordered by dependency.
  1. Combine the intent deny-list and the refusals into one list. Block
     at the eligibility check, migrate existing rows and define how to
     write changes and keep records.
  2. Build two rules on that list. Derive the current employer and explain
     the refusal when a person applies to their own company.
  3. Add search by name and move the consent picker to it. Remove the
     full enumeration once its last caller moves. This work is independent
     of the unified list.
  4. Replace the mock with one field for adding companies. Support name-only
     entries, bind certain matches at entry time and show connections on
     the list.
  5. Reconcile entries when a company registers or changes its name.
     Suggestions later split off into two layers, database first and then web.
  6. Let companies declare known names. This part can merge at any time
     because matching uses the declarations wherever they exist.

  Match internals and storage shapes stay implementation details bounded
  by the behaviors above.

- Adding any new uncapped company enumeration is prohibited per the
  standing list-reads convention once the search surface exists.
- The suggestion lane is the single place uncertain reconciliation surfaces;
  future match improvements widen suggestions, never silent connection.
- Blocked lists stay invisible to employers in every rendering (ADR-0117,
  ADR-0137), and no organization rows are created on the list's behalf —
  ADR-0120's two creation routes are unchanged.
