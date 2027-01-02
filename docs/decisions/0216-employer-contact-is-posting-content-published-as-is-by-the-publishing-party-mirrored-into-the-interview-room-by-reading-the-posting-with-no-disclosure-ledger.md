# 0216 — The organization supplies the employer name and each posting supplies the address and contact details

Status: Accepted (2026-09-03)

## Context

A company can rename itself without editing its jobs. Reading the employer
name saved with each job left the old name on listings until someone saved
them again. A candidate could see two names for the same employer. The
address and contact details can vary from job to job.

Interview-stage practice needs a channel in BOTH directions: the candidate
must be reachable on the day (ADR-0214 settles that side — a person's
contact channels are account attributes shared through a grant-only,
value-free ledger), and the candidate must be able to reach the employer —
to say they are running late, to ask where the entrance is, to confirm a
reschedule. Until this decision the employer side had no concept at all:
neither the posting nor the company profile carried a phone number or an
email address, so a confirmed interview left the candidate with a chat and
no number to call.

The temptation is symmetry — give the employer's contact the same staged
disclosure grammar the person's contact has. The two sides are not
symmetric. The person's channels are protected attributes on an account
that deliberately holds almost no PII; the employer's channel is a
publishing organization's public point of contact for a public document it
chose to publish. A disclosure gate on the employer side would protect
nothing and would delay exactly the information the candidate needs before
they have any relationship to gate on (an enquiry before any relationship exists).

## Decision

**The displayed name identifies the organization that owns the job.**
Public listings, candidate views and results for a candidate's AI use the
owner's current name for `hiringOrganization.name`, even if staff supplied
a different name through MCP. The staff preview uses the same name because
it shows what readers will see.

Access rights alone cannot select the name. A staff member can both edit
and preview a job. The candidate's AI can both show search results and
compare the inputs to an earlier assessment. A rename alone leaves the
saved inputs unchanged.

The saved document remains the source for editing, version comparisons
and publication readiness (ADR-0082). A current name cannot make an
incomplete posting eligible. Only the displayed name comes from the owner.
The website, address and contact details come from the posting.

**The employer's contact is content of the job posting, published as-is.**
The canonical posting contract carries an optional `contact` — a phone
number, an email address, and a one-line note (department, person in
charge, reception hours) — with at least one channel present. It lives in
the posting document, not on the organization: in practice the contact
differs per posting (a different recruiter, a different desk), and the
posting is the document the reader already holds. Because it is posting
content, every existing verb already carries it — create and update over
the product's MCP surface, the employer editor, the public job page, the
search hit, the schema.org projection (the standard `applicationContact`
ContactPoint, no matchwire extension URI) — and no new verb, table,
migration, or gate exists for it.

**The recruiting entity's address is posting content beside the contact.**
`hiringOrganization.address` is an optional one-line string in customary
domestic notation — prefecture, municipality, street number, building — kept
verbatim: never normalized, verified or geocoded, because matchwire displays
an address and never resolves one. It lives in the posting for the same
reasons the contact does: the posting is the document the reader already
holds, every existing verb already carries it, each edit leaves a
`job_versions` row that records the address the employer supplied, and no table,
migration or gate is needed. It projects to the standard schema.org
`Organization.address` as Text. The external-publication readiness
(ADR-0082) requires the address and the contact as items of the recruiting
entity's disclosure, while the market contract keeps both optional and the
market publish gate is unchanged. The address and the contact are never
filled in from a person, user or organization row: the write chokes store
the body they are handed.

**The contact needs no separate disclosure mechanism.** There is no
share request, no grant ledger, no withdrawal, and no staging by reach:
the employer is the publishing party and the value is public the moment
the posting is. The contact is also NOT a market publish item (the gate is
unchanged), NOT matching-relevant (editing it never lapses a decline), NOT
search material (it enters no chunk), and NOT part of the posting summary
that decision cards and chat headers carry — it is a line of the full
posting and nothing else.

**The chat mirrors the posting; it does not copy it.** When the pair holds
a confirmed slot, the chat shows the employer's day-of contact beside the
confirmed schedule by READING the posting at read time. Nothing is
snapshotted onto the slot and nothing is written to any ledger: a corrected
number in the posting is the corrected number in every chat (the same
read-time-current rule ADR-0214 applies to the person's channels). The line
is a value, not a request — it lives outside the chat's share-request
section and carries no chip and no verb — and it does not appear once the
pair has ended, because the ended chat is a closed record.

**Phone numbers are strings in customary domestic notation.** The contract
admits digits, `+`, `-`, spaces and parentheses and nothing else; it does
not normalize to E.164 and does not verify. The number is something a
person dials, never a delivery target of ours — verification would buy a
guarantee nobody consumes.

**Per-interview override is a property of the interview slot** — ADR-0217
decides it; the chat's seat changes only its resolution (override, else
the posting), never its face.

## Alternatives considered

- **Save every job when the company changes its name.** This creates
  versions, publication events and indexing work for jobs whose terms
  stayed the same. It can also invalidate an edit already in progress.
- **Replace the stored name on every read.** This hides what staff saved
  and makes a rename look like a change to the posting in comparisons
  with earlier versions.
- **Mirror ADR-0214: a staged disclosure of the employer's contact through
  a ledger** — protects nothing (the value is a public organization's
  public channel) and blocks the enquiry before any relationship exists that the candidate is
  entitled to make. Rejected.
- **One free-text contact string (the mock's literal shape)** — cannot
  become a `tel:` / `mailto:` link, and a later calendar file or
  confirmation mail cannot tell the phone from the email. Structured, with
  a note for the prose. Rejected.
- **Hang the contact on the organization (company profile)** — one desk
  per company does not match practice, where the contact differs per
  posting; a per-organization default that pre-fills the posting's field
  remains a possible later convenience. Rejected as the home.
- **Hang the address on the organization, or structure it (postal code,
  prefecture, municipality, street)** — the per-posting version ledger is
  what records the advertised disclosure, and a structured address invites
  validation and geocoding that nothing consumes; the work location's
  `PostalAddress` (ADR-0082's schema.org projection) is a different fact.
  Rejected; the organization default stays a later prefill convenience.
- **Snapshot the contact onto the interview slot at confirmation** — a
  correction in the posting would then not reach chats whose slot is
  already confirmed, the opposite of what a wrong number needs.
  Per-interview values are the
  override's job, not a freeze. Rejected.
- **Carry the contact in the shared posting summary fragment** — it would
  surface on decision cards and conversation headers where nothing needs
  it. The mirror sits beside the confirmed schedule only, where the place
  says what the value is for. Rejected.

## Consequences

- Readers see a rename on the next request. It creates no job version,
  triggers no reindexing and leaves the publication state intact. It produces
  no publication event (ADR-0234), so external search engines may still
  show the old name.
- Search uses the current name in generated title snippets. Quotations,
  the alias that matched and evidence behind a stored ranking retain the
  text that explains the result. A saved version alone cannot reconstruct
  the employer name a reader saw at a particular time.
- Employers state the contact and the address once per posting and they
  reach every face that renders the posting; the chat's day-of line follows
  the posting's current contact with no copy to go stale.
- The address is a market-optional line that the external-publication
  readiness (ADR-0082) counts as one of the six disclosure items, so a
  posting without it publishes on the market and stays off the internet.
- The candidate side's disclosure ledger (ADR-0214) stays the only contact
  ledger in the system; nothing on the employer side is revocable because
  nothing on the employer side is withheld.
- The publish gate, the decline-lapse projection, the search chunks and the
  summary fragment each pin the non-carriage of the contact and of the
  address in tests, so a later contract edit that widened either one's reach
  is red rather than silent.
- The per-interview override and the employer-facing reading of the
  candidate's shared contact are separate decisions filed beside this one.
