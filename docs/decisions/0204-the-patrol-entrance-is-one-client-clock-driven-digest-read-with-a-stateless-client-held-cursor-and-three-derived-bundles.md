# 0204 — The patrol entrance is one client-clock-driven digest read with a stateless client-held cursor and three derived bundles

Status: Accepted (2026-08-30, revised 2026-12-29)

## Context

A person who connects their own AI expects it to come back on its own rhythm
— a morning patrol — and to answer events (a new posting, a proposal, a
mutual, an interview slot) without waiting for a hand. Agents reach the
product over MCP only (ADR-0048). A client can schedule a visit or check
for an event before it starts the AI. Before this decision
the server offered no surface shaped for that visit: the delivery
feed is an unclassified all-events ref stream, and a patrolling agent had to
reassemble "what happened, what can I do, what must the person do" from many
reads with no resume point.

## Decision

1. **One entrance for a visit.** A candidate's AI calls `get_patrol_digest`
   to see what needs attention. The digest never answers a decision.
   Each answer still goes through its own tool so it can be audited.
   The read can draw a match round when needed. Before it returns jobs on
   a frame card, it must record an impression for each job (ADR-0072).
   If recording fails, the read fails. A repeat read that shows the same
   jobs records another display of each one.
2. **Only the client starts a turn.** A client can schedule a routine.
   On either HTTP entrance it can also use the
   [MCP Events extension](https://modelcontextprotocol.io/extensions/events/overview)
   (`io.modelcontextprotocol/events`) on revision `2026-07-28`.
   `events/list` offers one type, `notification`. The first `events/poll`
   returns a position. Subsequent polls return new notices in recording
   order. The client can filter by kind and deduplicate retries by delivery
   ID. The server recommends a minute between polls after the last page.
   - **An event is one notification.** It carries the kind, a reference and
     the time, and never content (ADR-0106). The agent reads content through
     the reads that check permission. On the candidate entrance the digest
     stays the one place that says what is open.
   - **Only poll is available.** In poll the client asks for new events and the server
     keeps no state for the client, as decision 3 stores no read position
     for a connection.
     Delivery to a registered address, the extension's webhook mode, comes
     later. It would store a subscription and sign what it sends, so it waits
     until a run on a real client has shown that a delivered event starts
     the agent's work there. Delivery on an open stream, the extension's
     push mode, is not offered, because the HTTP entrances keep no session
     between requests (ADR-0014).
   - **A subscription lives under the connection's grant.** It needs the
     permission to read notifications (`notification:read`) that the
     consent screen already grants, and the product adds no setting and no
     confirmation. Both methods check the caller and seat again. Revocation
     takes effect on the next request.
3. **The cursor is stateless and client-held.** "How far have you seen" lives
   in an opaque `base64url(JSON)` keyset token the client carries back — the
   established cursor precedent. The server stores no read position for the
   connection. A read on one device cannot advance the cursor on another.
   A first call with no cursor is bounded by a single-origin default window
   constant rather than reading from the beginning of time.
4. **Three bundles, derived — never stored.** The digest classifies into
   (a) what the AI coordinator did automatically for the person (the
   interview-slot auto-answers given inside the registered availability —
   the same scope the person's own record shows, acting subject named),
   (b) `within_your_permissions`, which stays empty because the connected
   AI has no standing delegation, and (c) `needs_person`, which lists open
   decisions up to the limit for each kind. A frame card appears in
   `needs_person`. The person can answer on the page or ask their AI to
   use a tool in `answerWith`. The connection needs permission for that
   action. Changing its scopes changes what the AI can do, without moving
   the card between bundles.
5. **Humans keep the escape hatch.** Notifications and the person's decision
   seat carry everything regardless of whether any client ever patrols; the
   digest is a curated read beside the delivery feed, replacing neither.

## Alternatives considered

- **Extend the delivery feed with classification fields** — the feed's
  contract is an all-events, body-less ref stream; the digest's (b)/(c) are
  classifications of open STATE, not events. Mixing them bends the feed's
  additive contract, so the two coexist instead.
- **Server-side per-connection read state** — adds an erasure-classified
  state surface and cross-conversation read-position races for zero gain
  over the existing carried-cursor precedent.
- **A digest that answers decisions within its authority** would make
  reading the list enough to act for the person. Keep each answer separate
  so the person can tell which action the AI chose.
- **Waking connected AIs from the server as the first entrance** — the
  client-clock digest ships first because it needs no new surface and works
  for every client that can schedule. Decision 2 names the signal from the
  server that follows it, and A2A specifically stays withdrawn (ADR-0048).
- **Calling each vendor's own start address with a token that the person
  pastes** — some AI clients start a task on a POST to an address of the
  vendor with a bearer token. The server would store a third party's secret
  for each person and speak one format for each vendor, the person would
  have to copy a token, and revoking the connection would not withdraw it.
  The Events extension uses the connection and the grant that exist, in one
  format for every client, at the product's own address and on a
  self-hosted installation too.
- **Waiting for the vendors before any work** — starting only when the
  extension leaves beta, when more clients support it or when a vendor names
  the plans that get it. The canon already asks that a person's AI can
  respond to events, and a start that depends on an announcement has no
  owner.
  The one technical precondition is the product's own, the protocol
  revision. Poll holds no state, so a change of the beta text costs little;
  delivery to a registered address adds stored state and a signature
  format, so it alone waits, for one real run.
- **Delivery on an open stream** — the extension's push mode needs a request
  held open, and the HTTP entrances build a stateless server for each
  request, so that revocation and scope changes take effect on the next
  request (ADR-0014). A held stream would add session state to deliver the
  events that poll delivers without it.
- **The person webhook alone (ADR-0106)** — it needs a public HTTPS address
  that the person runs, and most AI clients give a person none. It stays for
  a person who runs a server of their own.

## Consequences

- A connected AI covers a daily patrol in one call plus its own scheduler;
  the differential cursor makes repeat visits cheap and duplicate-action
  safe (what was already done arrives labeled as done).
- The AI coordinator's auto-answer record gains a person-axis read and index;
  what a person sees as done and what their agent sees as done stay the same
  scope by construction.
- A new kind of decision needs an entry in `needs_person` that names
  how to answer it. The tool that answers it checks the caller's authority.
- The default first-visit window bounds the cold start; anything older is
  reachable through the person's own pages, not the digest.
