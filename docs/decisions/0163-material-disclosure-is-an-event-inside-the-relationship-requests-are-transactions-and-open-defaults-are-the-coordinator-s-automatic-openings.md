# 0163 — Material disclosure is an event inside the relationship: requests are transactions, open defaults are the coordinator's automatic openings, and the share verb is bounded by the OAuth tier

Status: Accepted (2026-08-10). Revised twice on 2026-09-03 and once on 2026-12-28.

The first revision let a request row name either a subject or a material.
Each subject has its own definition of "answered" and its own explicit grant.
The second revision added contact channels as subjects. The contact-share
ledger records the answer. A fourth origin, `interview`, records the
coordinator's contact requests at interview confirmation.
The third revision added the setting that the product canon promises a
company: an organization chooses the stage at which the coordinator asks a
candidate for the name and the stage at which it asks for contact details. A
fifth origin, `company_stage`, records those requests.
[The organization's stage](#the-organizations-stage-for-the-name-and-for-contact-details)
says how the setting keeps the protection that this record gave the name.

## Context

ADR-0159 gave materials a consent engine — an append-only three-verb stream
(`policy_set` / `company_granted` / `company_withdrawn`), monotone pair
milestones, and a pure read-time gate — but the product around it still spoke
"sharing settings": a context-free shelf where the candidate configures
disclosure toward abstract companies. The redesign project (Redesigning material sharing —
disclosure within a relationship) adjudicated that a material changes hands inside a concrete
selection relationship: a specific company asks, under a specific job, and the
candidate answers. The employer side already declares submission materials on
the posting (kind × stage × necessity), and the candidate side already holds
per-material standing policies — what was missing is the object that connects
an ask to an answer, and a rule for when an ask needs an answer at all.

## Decision

Five principles, executed as one request layer over the untouched consent
engines:

1. **A request is a transaction, not consent — and one grammar covers every
   shareable.** One object (`material_requests`) with five origins —
   `declaration` (generated from the posting's declared materials when the
   pair reaches the declared stage), `adhoc` (filed by a staff member, or
   their own MCP-connected AI, from the candidate detail page or the chat),
   `offer` (a code name kept for the row: the coordinator's own identity
   ask, filed when the candidacy reaches `offered` while the name is still
   closed towards the organization — the floor under acceptance, ADR-0200),
   `interview`
   (the coordinator's own contact requests at interview confirmation,
   one per pair × job × channel, for every channel the ledger does not
   already hold; the confirmation itself is no milestone reach and opens
   nothing, so the ask is the person's explicit door), and `company_stage`
   (the coordinator's requests for the name and for each contact channel
   when the pair reaches the stage that the organization set for that item
   while the item is still closed; see
   [The organization's stage](#the-organizations-stage-for-the-name-and-for-contact-details))
   — and one mutable
   three-status state machine
   (`open → fulfilled | declined`, terminals absorbing). It lives on the
   (organization, job, person) pair axis: the job dimension belongs to the
   REQUEST layer only, while consent stays organization-scoped. The asked
   `kind` is a material kind or a subject kind (2026-09-03 revision,
   design ruling D-038). The person's name (`identity`) rides the
   same row — a subject row carries no `detail`, no `stage`, no resolved
   material (CHECK-bound), and can never originate from a declaration,
   because a posting must not declare a name as a submission material (that
   would route the identity policy engine around through an application
   precondition; `JOB_MATERIAL_KINDS` stays the four material kinds). The
   contact channels (`email`, `phone`) sit in the same seat: a
   request is filed whether or not the person can share the channel yet —
   the ask is the ask, and the employer sees "waiting" honestly; the
   person's answer face is where a missing number leads to the account
   settings (D-011/D-014) instead of a share verb. A new round is a new
   row; only "one open per pair × kind" is constrained, plus "one identity
   ask per pair × job", "one interview ask per pair × job × kind" and "one
   `company_stage` ask per organization × person × kind while it is open or
   declined".
2. **Already answered is windless; unanswered is a decision — read per
   subject.** "Answered" is read off the RECORD of the asked subject
   : for a material, the ADR-0159 gate's recorded openings toward
   the asking organization; for the name, the pair's consent fold at `full`
   (the same fold every employer-facing read renders, ADR-0200); for a
   contact channel, the presence of the (pair, subject) row in the
   contact-share ledger (`contactRecordOpen`, ADR-0214). Over an
   open record an ask creates no decision — a declaration produces no row
   (the ADR-0159 auto-open and its notification are the whole event), and
   an adhoc ask is born `fulfilled` with `resolution='delegation'` — the
   employer sees "already answered", the candidate keeps a
   notification-only receipt. An ask with nothing recorded open enters the
   candidate's decision seat, and WHY the record is closed is not the
   ask's business: a `private` policy, a stage not yet reached, a policy
   loosened only after the pair's reach (the fire points record openings; a
   later policy change does not), a number registered after the reach or
   not at all, and the person's own standing withdrawal all read the same.
   The opening forecast (the earliest milestone at which any non-`private`,
   non-withdrawn material auto-opens) remains the FORECAST and wording
   vocabulary, not the windless judgement.
3. **The consent streams' vocabularies are closed; the answer's writer is
   the subject's own explicit grant.** No fourth verb anywhere. Answering by
   share lands as the ordinary grant on the asked subject's stream through
   its existing choke — `company_granted` (`grantMaterialShare`) for a
   material, the person's explicit `granted`/`full`/`consent` row
   (`grantConsent`, `grant_trigger` NULL: the reason is the request row
   beside it) for the name, a `grant_trigger='request'` ledger row
   (`recordContactGrantByAnswer`, the contact-share choke's answer arm) for
   a contact channel — and, being the person's explicit act, it
   appends even over their own standing withdrawal (reopening is the
   person's act alone — by their own hand or their own AI's, ADR-0200; this
   IS that act, which the milestone seam's armed condition can never be).
   Declining writes NO consent event — it is the request row's state. A
   declined declaration never regenerates at later milestones (ADR-0109: the
   coordinator never passes over a human rejection); re-asking is a new
   adhoc round by the staff member or their AI.
4. **Explicit grants enter through context only.** The share verb fires from
   the surfaces where the relationship is visible — answering a request, or
   the chat's own materials panel — never from a context-free settings list.
   The person's own AI enters through the same doors over MCP, under the act
   tier of its OAuth authorization; there is no separate consent surface for
   it and no narrower one.
5. **A visible decline is the breakwater.** Requests carry origin, requester,
   and timestamps, and both faces read the pair's request history — declined
   included. Rate limiting stays a read-side future option over those same
   columns (period × pair × requester aggregation needs no schema change);
   the structural limits are the open-uniqueness and the visibility of
   refusals.

### The organization's stage for the name and for contact details

The product canon says that a company configures the stages at which the
name, contact details and documents are requested, and does not request them
again each time (§2, §6, §7 Sharing request). Documents had that setting from
the start: a posting declares them with a stage. The name and contact details
had only the two fixed requests (`offer`, `interview`) and a staff member's
hand. The third revision builds the setting for them, in a form that keeps
the rejection below of a name on the posting.

- **Where it lives.** `organizations.name_request_stage` and
  `organizations.contact_request_stage`, both empty by default. The name's
  stage is one of the three milestones. The stage for contact details is
  `match` or `scheduling`, because a confirmed interview comes before a
  passed interview and a later value would never ask before the `interview`
  request does. One stage covers both contact channels. No posting holds the
  setting or shows it, and no candidate sees it before a request arrives.
- **Who sets it.** An administrator of the organization, on the
  organization's page. `setSharingRequestStages` in `org.ts` is the one
  writer, and it checks the administrator's seat in the transaction that
  writes. Saving writes the two columns and files nothing (design ruling
  D-002). A candidate who is already past the new stage is asked when the
  selection reaches its next milestone, the same way the person's own
  setting catches up at the next reach.
- **What it does.** `recordMaterialAutoOpens` ends with
  `fileCompanyStageRequests`, on a job's seat and on the agreed terms alike.
  For the name and for each contact channel it files one open
  `company_stage` request when the organization set a stage for the item and
  the reach is at or past it, the item's record is closed towards the
  organization (principle 2's record read), and the organization has no
  request for that item to this person that is open or declined, from any
  origin, on any seat. The last condition is the canon's "declined disclosure
  stays declined; do not repeatedly request the same item from the same
  person": a declined item is not asked again by the setting, and a person
  in two selections with one organization is asked once. A fulfilled earlier
  request does not stop a new one, so a later selection asks again after the
  item has closed. `material_requests_company_stage_unique` decides two
  reaches that race.
- **What it never does.** The setting only files a request. It writes no
  consent and no ledger row: the item opens through the person's own setting
  or the person's explicit answer, as before (principle 3, ADR-0200). No
  transition, eligibility rule, match or posting reads the setting or a
  `company_stage` row, so the request is never a condition of expressing
  interest, of a proposal or of any later step. The two fixed requests stay
  as they are. At the reach of `offered` the arm leaves the name to the
  `offer` request, which says that acceptance needs the name, and asks for
  the contact channels only. An open `company_stage` request on the same seat makes the
  fixed request for that item a silent no-op through the open-request index,
  and a declined one does not stop the `offer` request, because an
  acceptance needs the name (ADR-0200).

The staff member's own AI reads and sets the two stages through MCP tools
that a later change adds. Until then the organization's page is the only way
to set them.

### Why the application stage was retired

`application` was the one declared stage outside the milestone engine — the
candidate-side application move itself was the event and the consent carrier,
executed as a precondition at the web and MCP application doors. The doors
retired (product canon §7–§8: an application is the candidate expressing
interest; the record opens on the employer's first proposal), so the stage
had no event left to process. Removing the application step also removed
the gate and its fulfilment writer. Only the three milestones remain in
`jobMaterialStageSchema`. Migration 0210 moved stored `application` declarations
and request rows to `match`, the milestone that the application used to reach.
The original plan numbered the migration 0209. The journal assigns 0209
to the résumé update and 0210 to the SQL that the integration test loads
for the stage change. The same engine now evaluates every declaration at
a milestone.

Two mechanical consequences, adjudicated here: the declaration unique's
predicate excludes `declined` rows (`origin='declaration' AND status <>
'declined'`), moving the "a declaration generates once — and never again
over a decline" invariant from the constraint into the generation chokes'
any-status exclusion check (unchanged behavior, ADR-0109); and the ONE
exception to "nothing stacks over a decline" is the candidate's own Express interest
designation, which may insert a new born-fulfilled round — withdrawing a
decline is the person's own act (theirs or their AI's), never the
coordinator's.

## Alternatives considered

- **A `request` verb inside the consent stream** — rejected: a request is
  mutable coordination state with an employer author; the consent stream is
  the candidate's own append-only history. Mixing them would force the fold
  to know about transactions.
- **A parallel `disclosure_requests` table for subject asks** —
  rejected: it would duplicate the state machine, the open-uniqueness, the
  decision-seat arm, the chat history, the notification kinds, and the MCP
  list for a second grammar of the same act; the cost of the shared row is
  one CHECK over the material-only columns.
- **Adding `identity` to `JOB_MATERIAL_KINDS`** — rejected: a
  posting could then declare the name as an application precondition and
  bypass the identity policy engine. The third revision keeps this
  rejection. A posting is what a candidate reads before expressing interest,
  and a declared document carries a required-or-optional mark, so a name
  declared there reads as a condition of applying. The organization's stage
  is stored on the organization, appears on no posting and carries no such
  mark.
- **A setting that opens the name at the organization's stage** — rejected:
  only the person's setting or the person's explicit answer opens a record
  (ADR-0200). The organization's setting can only ask.
- **A setting that moves the two fixed requests** — rejected: an acceptance
  needs the name, and the confirmed interview is the moment the day's
  contact matters. An earlier request is an addition to them.
- **A stage per job** — rejected: it would sit on the posting, the place
  rejected above, and the candidate's side is one setting per person.
- **Filing requests when the setting is saved, for pairs already past the
  stage** — rejected: a change of a setting is not retroactive on either
  side (D-002), and one save would send requests to every candidate in
  selection at once.
- **A new `grant_trigger` value for the request answer on the NAME's
  stream** — rejected: a hand-written grant is exactly what
  `consent_records.grant_trigger` NULL already means; the neighbouring
  request row names the reason. The contact ledger is the other way round
  : its column is NOT NULL and the record rail derives every
  sentence from it, so the explicit answer carries its own name, `request`
  (`contactGrantTriggerSchema` = the reach vocabulary ∪ `request`; the
  name's vocabulary stays four).
- **Filing a contact ask only for people who already hold a number**
  — rejected: a person without a number needs the row to
  decline, and the row to turn into a share verb once they register —
  without it there is nothing to answer.
- **Filing the contact asks at slot proposal instead of confirmation**
  — rejected: proposal is the scheduling reach, where the
  default fire point already writes the ledger for most people, so the ask
  would be redundant there and anticipatory for a person without a number
  (D-009); confirmation is the moment the day-of channel matters.
- **Extending consent to the job axis and folding requests into it** —
  rejected: `canDiscloseMaterial` and `material_consent_records` are
  organization-scoped and complete; the job axis is request-layer context.
  Folding would mean redesigning the read gate for no disclosure change.
- **Refusing an adhoc ask over an already-open record** — rejected: "already
  open" is the honest answer to the employer, and a refusal would leave the
  candidate no receipt (principle 2's notification).
- **Re-generating declined declarations at each later milestone** —
  rejected by principle 3 (ADR-0109).

## Consequences

- The employer's ask and the candidate's answer are one auditable object;
  "why is this open" is answerable from the request row plus the consent
  stream, in that order.
- The decision seat only ever carries asks the candidate's record does not
  already answer — policy widening retroactively silences nothing (rows
  already open stay open decisions, and nothing opens before the next
  milestone fire point) while future reaches under the widened policy stay
  windless.
- The opening forecast is kind-blind (the shelf has no content-kind axis),
  so matching a concrete material to an asked kind stays the answering
  party's judgment — the person's or their own AI's — on the answering
  surfaces.
- The open defaults are also readable FORWARD, as an **opening forecast on
  declared asks**: the employer-side glance surfaces (the pipeline
  row's material status chip, the candidate detail page's
  declaration-schedule note) may say that a declared ask is expected to be
  satisfied windlessly by its declared stage — and only that binary
  forecast. Raw policy values and the forecast's own milestone (an opening
  instant possibly earlier than the declared stage) are never disclosed. The
  forecast is non-binding and read-time: the candidate can change a policy,
  the shelf, or withdraw at any moment, and the forecast disappears on the
  next read. Before it existed, the employer learned this fact only by
  firing an ask (`autoAnswered` / a born-fulfilled row) — the forecast
  removes that round-trip: state instead of nudging (Show status instead of
  sending reminders).
- Fulfilment via `company_granted` means the grant outlives the request row
  (person erasure cascades the request; the consent event survives
  pseudonymously) — the accountability story is ADR-0159's, unchanged.
- An evaluation request asks for a résumé once: its page and
  `request_evaluation_resume` file only the first résumé ask between the job
  and the candidate, and only while the candidate's record opens no material
  to the organization. After any answer — and over an open record, which is
  already a row the evaluator reads — they refuse and write nothing, so the
  candidate is not told again that the material is already shared, and a
  declined ask is not asked again from that side. This narrows two callers, not the seam: a new round stays a new row
  (principle 1), and asking again stays the hiring team's hand from the
  candidate page and `request_material` (principle 3), whose description
  tells the employer's AI not to repeat a declined ask unless the staff
  member it acts for says so.
- The employer face's `request_material` asks exactly what a staff member
  can ask from the candidate detail page — the material kinds; a
  name or a contact channel is asked by the coordinator — at the stage the
  organization set, at the offer and at a confirmed interview — and opens
  only by the person's own setting or answer (ADR-0200, ADR-0214), never
  per ask by a staff member's AI. On the candidate face `share_material` answers a material ask
  with the material grant and a subject ask with the subject's own grant —
  the person's own AI grants exactly what the person can grant — and
  `decline_material_request` may decline any ask (a decline is not consent).
  The candidate's AI needs the act tier to answer.
- The MCP twin speaks this layer with four verbs:
  `request_material` (the employer ask, under the connected staff member's
  own permissions, like `reply_to_candidate`), `list_material_requests` (the
  person's own list), and the candidate answers `share_material` /
  `decline_material_request`. The share choke
  (`fulfillMaterialRequestByGrant`, the same writer the decisions page
  calls) lands the ordinary `company_granted` as the person's act whether or
  not the record already opens the material — "already answered" is read at
  FILING (principle 2), never at the answer. What the AI may land is decided by
  the OAuth tier alone: a read-tier credential is refused, an act-tier one
  grants what the person could grant by hand. Title-wise this IS the
  decision: open defaults are the coordinator's automatic openings, and the
  share verb is bounded by the OAuth tier.
