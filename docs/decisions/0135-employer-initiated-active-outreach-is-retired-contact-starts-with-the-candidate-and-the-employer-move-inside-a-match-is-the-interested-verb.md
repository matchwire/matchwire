# 0135 — Employer-initiated active outreach is retired — contact starts with the candidate, and the employer's move inside a match is the proposal

Status: Accepted (2026-07-30; 2026-08-16 the `candidates:engage` consequence
below is overtaken by ADR-0181 — the permission-key vocabulary is retired and
the proposal is gated by `requireFullStaff` alone. Every other ruling here is
unchanged)

## Context

The employer realm shipped an active outreach lane: a scout compose surface
(message plus an optional nomination enclosure in one send), a monthly
organization-wide send quota with faces on the staff home, the job page, and
the candidate detail page, a re-outreach band re-surfacing quiet scout
threads, a 24-hour recall window for mis-sends (ADR-0118), and MCP twins
(`send_scout`, `get_scout_quota`, `list_rescout_candidates`). A send was a
composite fact (ADR-0069/0084/0118): thread opening + first message +
optional nomination + the employer's row on the interest spine
(`job_to_person` × `interested`) — which made `sendScout` the only writer of
that employer-side row and the only production caller of the thread-opening
core.

The 2026-07-28 UX audit adjudication (see ADR-0134 for search)
ruled as constitution: employer-to-candidate active sending is removed from
the spec. Contact starts with the candidate only (candidate→employer stays
open). Mutual intent inside a match — the candidate's Express interest and the
employer's proposal, in either order, opening the one chat between them —
survives as match progression, not as sending. Controlling contact with a
send quota is rejected as a concept.

## Decision

- **Employer-initiated active outreach is retired, as concept and as
  implementation.** No employer-side surface or tool sends a first message to
  a candidate. This covers the scout compose surface (nomination enclosure
  included), the send seam (`sendScout`), every outreach entry link (the
  candidate detail page's door, pool member send links, match-row send
  links), the re-outreach band over quiet threads, the recall UI, the
  send-side LLM rewrite contexts, and the three MCP tools above. Retired
  routes 404 with no redirect (the ADR-0134 retirement posture).
- **Contact starts with the candidate.** Nothing reaches a candidate from an
  employer before the candidate has acted: a candidate enters an
  organization's view only by matching one of its jobs or by sending Express interest
  to one of them from search (ADR-0143), and no words travel before mutual.
  The employer side holds no thread-opening verb and no first message;
  `openThreadCore` stays in the messaging spine as the opening choke that the
  mutual transition composes (ADR-0142).
- **The employer's move inside a match is the proposal.** What sendScout
  bundled reduces to the move alone: the employer proposes one or several of
  its published jobs to a candidate the organization may see — recorded as
  one `interests(direction: "job_to_person", kind: "offered")` row per job
  through the one choke `proposeJobs` (all jobs or none; it composes the one
  interests writer) — with no message attached, no thread, no quota. A job
  the candidate's private conditions exclude shows “Cannot propose” with no
  reason. Its web face is the proposal picker on the candidate detail page
  (the old door's seat) and, once the pair's chat exists, inside that chat —
  never on list rows, so the move is made where the judgment material is.
  Its MCP face is `propose_jobs`; the staff member's own connected AI holds
  it at full parity, and the employer arm of `express_interest` is gone
  (`job_to_person` × `interested` refuses as a direction mismatch — rows
  written under that spelling before the vocabulary merged are read as the
  proposal). The candidate receives one decision item per company (the
  `proposal` seat, keyed by organization) and answers each proposed job
  Express interest or Pass through `answerProposal` (`person_to_job` × `interested`
  / `passed`); Pass adds nothing to the decided log, notifies nobody, and
  allows re-proposal — the employer's own status line alone says “Again
  you can propose”. Mutual formation, display (band/badge), and the
  notifications (`proposal_received` — one per proposal, and
  `mutual_interest`) ride the same fold.
- **Mutual opens the chat.** The candidate's Express interest and the employer's
  proposal, in either order, form mutual, and mutual opens the ONE chat
  between that candidate and that company; ADR-0142 carries the mechanics
  (the opening is composed into the mutual transition; when the pair's chat
  already exists, the newly mutual job becomes its current topic). The
  candidate does not go back to search to apply to the same company's other
  jobs — a further job reaches them as a proposal inside the same chat, and
  Apply means exactly the candidate's Express interest.
- **The send quota is rejected as a concept, not relocated.** The monthly
  send limit and every face of it are removed. This is distinct from
  ADR-0133's billing matching-volume quota, which constrains new matching
  volume, never contact, and is untouched by this decision.
- **Historical scout threads stay readable; the counter-request lane goes
  with the send.** A candidate who received a scout before the retirement
  keeps that thread in their chat list, readable and answerable as a chat —
  reply, interview slots, the reception MCP tools, the person-only
  reply-draft lane. The counter-request lane (Offered terms · Discuss terms · Revised offer)
  is retired outright with its screens: terms are talked over inside the
  chat by the parties and their agents, not requested through a form.
  The lane's own tables go with it: the structured terms sibling
  (`nominations`) and the request rows (`counter_requests`) are dropped, not
  frozen — no surface reads them, the market statistics take their supply
  from published job postings (ADR-0130), and neither is history a person
  can read; the scout thread's messages stay. The `scout_received`
  notification kind keeps its schema membership with zero issuers
  (additive-only vocabulary, the ADR-0068 dormant-kind posture).
- **Recall retires with the send (ADR-0118 superseded in substance).** The
  recall write path and UI go — nothing new can be recalled when nothing is
  sent. The read side survives as canon: `threadNotRecalledSql` keeps
  excluding historically recalled threads from every candidate-side read of
  a historical scout thread, and the write-once `first_read_at` stamp through
  `markThreadRead` stays messaging discipline. ADR-0118 carries the
  retirement note in place.
- **Retirement is enforced, not just documented.** The three retired tool
  names are name-banned in the tool-surface census, and a repo absence sweep
  (`retired-outreach-vocab.test.ts`, the ADR-0134 pattern) fails any source
  or active planning document that reintroduces the send vocabulary.

## Alternatives considered

- **Keep a reduced send (smaller quota, or flag-off)** — rejected; the ruling
  removes sending from the spec, and a flag keeps a seat for reintroduction.
- **Pure removal without the proposal** — rejected; `sendScout` was the sole
  writer of the employer-side row on the interest spine, so a pure removal
  would leave the employer no move at all and mutual could never form. The
  proposal is not a successor to sending — it carries no words, reaches only
  a candidate the organization already may see, and is the employer's half
  of mutual.
- **A proposal with a message attached** — rejected; a word from the
  employer before mutual is the outreach this decision removes, whatever
  verb carries it. The proposal names jobs and nothing else; the first words
  belong to the chat that mutual opens.
- **Re-home the send quota under ADR-0133's billing quota** — rejected; the
  ruling rejects send quotas as a concept, and the billing quota gates
  matching volume, not contact.
- **Delete historical scout threads too** — rejected; it would orphan
  captured rows and take readable history from candidates. With supply
  stopped, the history stops growing on its own.
- **Redirect retired routes** — rejected; 404 is the retirement posture, and
  a redirect would brand some surface as the successor of sending.

## Consequences

- Four PRDs are superseded and deleted with this decision: scout send UI,
  scout send MCP, offer/nomination UI, offer/nomination MCP. The rescout half
  of the recommendation pair (UI + MCP PRDs) is cut; the rising-talent half
  stays pending its own ruling (ADR-0134's recorded open tension; since
  resolved — retired, and the pair's remainder superseded, by ADR-0139).
  This ADR is the supersession record.
- The employer report funnel's first stage keeps its `interests`-derived
  meaning and takes proposals as its supply; its wording moves to the
  proposal vocabulary. Internal identifiers (stage id, the `scouts`
  namespace) are the vocabulary-alignment follow-up's business, not this
  decision's.
- `candidates:engage` keeps its RBAC seat; its meaning narrows to the
  proposal plus internal operations (2026-08-16: the seat itself is gone —
  ADR-0181 retired the permission-key vocabulary whole, so the proposal is
  gated by `requireFullStaff` alone and is made from the candidate detail
  page).
- The e2e serial chain loses its quota ordering constraints (the reason
  retries were pinned to 0 weakens to the remaining one-way doors).
- Neighboring rulings from the same adjudication ship separately:
  one-match-at-a-time, decision-queue unification, vocabulary alignment,
  navigation redesign, decision-material surfaces, and the remaining two
  employer-facing candidate lists.
