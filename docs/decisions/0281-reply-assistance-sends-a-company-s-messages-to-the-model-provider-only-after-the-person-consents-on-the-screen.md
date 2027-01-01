# 0281 — Reply assistance sends a company's messages to the model provider only after the person consents on the screen

Status: Accepted (2027-01-01)

## Context

matchwire prepares two things for a person from a company's messages in a
chat. It drafts the person's reply, and it finds which messages ask for a
profile section that is empty. Call the two together reply assistance. Both
send the text of the company's messages to the model provider, which is a
third party to the two people who exchanged them.

Until this decision the preparation started by itself. A company-side message
enqueued `agent:conversation_reply_draft` for the chat's candidate a minute
later, and the reply box's draft button ran the same generation on a press. No
screen said what was sent or to whom, and no setting stopped it. A person
could not refuse without leaving the chat.

A message is the correspondence of two parties. In jurisdictions that protect
the secrecy of communications, an operator may hand the content of a message
to a third party only with the valid consent of the person whose message
service it is, and a general acceptance of terms is usually not that consent.
An operator that runs this software must be able to show that each person
agreed to this particular processing after reading what it does. The model
provider is fixed in code (ADR-0011, ADR-0018), so the software can name it.

## Decision

- **Reply assistance is off until the person consents.** No row means no
  consent, and that is every person's state, existing people included. The
  migration creates an empty table and writes no row.
- **The consent is recorded per person in `reply_assist_consents`**, a
  mutable, erasable, person-owned preference with the Delegation setting's
  posture (ADR-0109): person FK CASCADE, one standing row per person on a
  partial unique, a stop marks the row, and a new consent appends a row. The
  times of each consent and each stop stay readable while the person lives,
  and all of it dies with the person. `reply-assist-consent.ts` is the only
  writer (ADR-0101).
- **A consent names the notice the person read.**
  `REPLY_ASSIST_NOTICE_VERSION` in `@matchwire/schema` is that notice's
  version, and a consent counts only for the version in force. Whoever changes
  what is sent, the provider or the purpose raises the version, and every
  person is asked again.
- **Three places ask before a message leaves, and each fails closed.** The
  message seam enqueues the preparation only for a candidate whose consent
  stands. The preparation asks again before it reads the chat, so a job
  enqueued before a stop, or before this decision shipped, reads nothing. The
  reply box's draft request refuses `consent_required` before it reads the
  chat.
- **The person consents and stops on the screen, where the notice is.** The
  chat shows the notice when a person who has not consented presses the draft
  button, and one press records the consent and makes the draft. The settings
  show the same notice beside a switch that turns reply assistance on and off.
  No MCP tool grants or stops it: a consent that a connected AI gave would be
  a consent to a notice the person did not read.
- **A person who has not consented loses only the processing.** Messages are
  stored, delivered and notified as before, the person's agent is woken as
  before, the reply box sends as before, and a draft or an asked item that
  already stands stays.
- **Polishing the person's own text is outside this consent.** It sends only
  what the person typed and has not sent, on the person's own press, and no
  message that somebody else wrote.

## Alternatives considered

- On by default with a switch to stop — processing would start before the
  person read anything, which is the state this decision ends.
- Treat acceptance of the privacy policy as the consent — a general acceptance
  does not show that the person agreed to this processing, and people who
  accepted earlier never saw this notice.
- A column on `persons` — it keeps neither the notice version nor the history
  of stops.
- An append-only capture ledger like `legal_acceptances` — the rows would
  outlive the person as pseudonymous records that prove nothing about anyone,
  and the Delegation setting already shows the lighter posture.
- Ask at the job only — a preparation enqueued every minute for people who
  never consented is work that does nothing, and the queue would hold a row
  per chat for no reason.
- Ask at the enqueue only — a job enqueued before a stop would still send the
  messages.
- Leave the draft button outside the consent because the person pressed it —
  the person who presses has not been told that the company's messages go to
  a third party.
- Show the notice as a standing card in every chat — a person who decided not
  to consent would read the same request on every visit.

## Consequences

- Until a person consents, no company message of theirs reaches the model
  provider, and the draft and the asked-item card do not appear for them. The
  first draft now costs one more press.
- A message that arrived while reply assistance was off gets no preparation
  afterwards. A draft made after the consent reads the chat's recent window,
  which can include such a message, and the notice says so.
- A change to what reply assistance sends is now a change to a notice in four
  locales and a version, not only to a prompt.
- An operator still has no switch that stops reply assistance for everyone at
  once. That is a separate decision.
- The notice names the provider that the software calls by default. An
  operator who turns on the recording of prompts and outputs in traces
  (`MW_TELEMETRY_RECORD_IO`), or who routes model calls through a relay, adds
  a recipient that the notice does not name, and must tell people so before
  doing it.
- The person's connected AI can read a standing draft through
  `get_conversation` as before, and cannot turn reply assistance on or off.
