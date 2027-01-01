# 0164 — Transactional mail is one designed surface: a single body grammar, subject lines that carry the errand, and text as the skeleton under an optional light HTML layer

Status: Accepted (2026-08-10)

## Context

Every mail this product sends — seven auth mails on the synchronous SMTP seam
(ADR-0098) and nine candidate notification mails on the jobs queue (ADR-0068)
— was written as the output of the mechanism that happened to need it, never
as a surface someone reads. The representative symptoms: the org self-serve
signup mail opened with internal vocabulary ("We received your self-service organization registration
request" — ADR-0120's own words, addressed to a company founder); the email
verification body was one sentence and a URL, stating neither its one-hour
expiry nor what happens if the link is ignored; the password-reset mails
carried no "if this wasn't you" line at all; and the staff invitation named
neither the inviting organization nor what matchwire is, leaving a stranger a
message shaped exactly like phishing.

The surrounding surfaces were designed and the mail was not: the send-completion
component and the explicit landings are adjudicated in ADR-0161, so the only
undesigned step was the one that actually reaches the reader's inbox — a place
where a person decides to open, doubt, or discard on the strength of one line.
This category also carries a specific burden: the worst impression in the
hiring market is "automated email" (the top scout complaint at 59%), so
administrative mail from the product built to end template correspondence
cannot itself read as machine output.

The team compared all sixteen messages with 44 examples from Japanese services and global SaaS products. The survey exposed the risk of mixing promotion with administrative mail.

## Decision

Transactional mail is governed as ONE surface with one grammar, not per-mechanism
copy. Its rulings:

- **One body grammar, every mail.** Receipt (whose action, one line) → action
  (what opening it does, plus exactly one link) → expiry and restart (the number,
  and what to do once it lapses) → reassurance (discard if unexpected) →
  signature. The reassurance is the request to discard, never a generic
  apology. The two staff-facing mails (`staffInvitation`,
  `orgSignupVerification`) still carry a sentence naming
  the concrete thing that does not happen unless the link is opened; that
  sentence is a remnant this rule allows to be shortened, not an exception to
  it.
- **The subject carries the errand; the sender display name carries the brand.**
  The `matchwire ` subject prefix is retired: the From display name already
  occupies that slot, and the front of the subject is the most expensive real
  estate in an inbox list. A proper name enters a subject only when it is the
  trust anchor (the inviting organization); a realm marker enters only where
  the two realms collide for one address (password reset). This ruling is
  paired with, and depends on, the ban on urgency vocabulary below — a
  brand-less subject plus alarm words is the shape of phishing.
- **Text is the skeleton; light HTML is an optional layer over it.** The field
  survey found the auth-mail norm genuinely split — plain text in Japanese
  services, light HTML with a text alternative in global SaaS — with one shared
  invariant: a complete text part always exists. So the text body is authored
  first and always shipped. An HTML layer, when present, is multipart with that
  exact text as its alternative, uses one shared layout, embeds no images and no
  external assets (the SMTP-only self-host floor of ADR-0098 stays intact), and
  prints the literal URL directly beneath its button so a reader can always see
  where a link goes. The button's destination is only the URL that the sending
  code appended and hands to the HTML layer; the shape of a line never makes a
  button. Every value that a person wrote, such as a name or a note, is folded
  to one line before it enters the text, so it cannot add lines or paragraphs
  to the skeleton the HTML is derived from.
- **Names anchor trust; the candidate's situation forbids them.** Employer-facing
  mail names the organization (an invitation says which company invited you and
  what matchwire is to them). Candidate notification mail never puts a company
  name or job title in a subject or preview — an employed person's screen is
  read over their shoulder. Both follow from the same reader-first rule.
- **A staff notice names its company only to a reader with seats at several.**
  The first line of the email's body and of the push names the company, where an inbox
  preview and a collapsed push show it. The subject keeps the errand. The
  email also asks the reader to log in with the address that received it,
  because a link opens the company of whichever staff account is logged in. A
  push cuts the name at 40 characters, because a name has no limit and a push
  has one. The core adds these lines around every staff notice, and the words
  of a kind that a module adds stay as they are. A reader with one seat sees
  none of them, because their notices can only be about that company.
- **No promotion, no measurement.** Nothing that sells rides a transactional
  mail, and no open-tracking pixel or click instrumentation is embedded. The
  preference footer states only that delivery can be changed in settings.
- **Locale is resolved per reader, one language per mail.** Auth mail uses the
  request locale of the action; the invitation uses the inviter's; notification
  mail uses the stored `persons.locale`, which is therefore initialized from the
  resolved locale at person creation rather than left at the `en` default. No
  bilingual bodies.
- **Every mail is authored in all four locales** (ADR-0099) and, for auth mail,
  through the catalog — a claim about behavior (an expiry, a restart path) is
  written only after that behavior is confirmed in code.

## Alternatives considered

- **Keeping the `matchwire ` subject prefix** — the majority pattern in the
  surveyed field (brand in subject at roughly 20/22 global, 13/22 Japanese via
  【】). Rejected: the display name already carries it, and the surveyed
  alternative convention — status in the subject, brand in the sender — spends
  the subject on information instead. Searchability is preserved by the sender.
- **Heavy HTML templates** (imagery, decorative bands, social footers, profile
  cards embedded in notifications) — observed in the field, including at a
  competing career network whose message notifications embed the other party's
  photo and employer. Rejected: it is the doorway through which promotion
  enters transactional mail (also observed), and embedding who-and-where in a
  candidate's mail contradicts the secrecy ruling above.
- **Text-only forever** — the original ruling in the research draft, on the
  reasoning that HTML requires asset hosting and hides link destinations.
  Revised the same day: inline-CSS, image-free HTML needs no assets and does
  not touch the self-host floor, and the button-plus-literal-URL pattern
  preserves destination visibility. The layer is admitted under the conditions
  above; the text skeleton it wraps is unchanged.
- **Courtesy salutations (“◯◯”)** — the polite Japanese default, and common
  in the surveyed Japanese mail. Rejected for auth mail: identity is not yet
  established (only an address is known), so it adds ceremony without
  information. Proper names are spent where they inform.
- **Device/IP metadata in every mail** (the security-notice convention) —
  rejected as noise that raises anxiety for most readers; the one-line request
  to discard the mail if unexpected does the same work more kindly.
- **Reply-To and support replies** — deferred: presenting a repliable address
  while no one reads the mailbox is dishonest. Revisit together with a support
  operation, retiring no-reply at the same time.
- **`List-Unsubscribe` headers** — deferred: every notification kind is a
  consequence of the person's own action and is switchable in settings, and
  volume is far below the bulk-sender thresholds that make the header
  meaningful. Revisit as volume grows.
- **New mails** (welcome, password-changed, new-device) — out of scope here.
  A welcome mail duplicates the `/welcome` landing, and change-confirmation
  mail belongs with the design of the change features themselves.

## Consequences

- Mail copy stops being a per-mechanism afterthought: a new mail cannot ship
  without a receipt line, an expiry line where a deadline exists, and a
  reassurance line, and mail-copy PRs are walked in mailpit across four locales
  before merge.
- The catalog and renderer grow per-kind variables (organization and company
  names), so composition sites must pass real data — an invitation without its
  organization name is now a defect, not a style choice.
- Notification mail becomes honest about language only after `persons.locale`
  is initialized at creation; until then, improved Japanese bodies would not
  reach the readers who need them. Existing rows are deliberately not
  backfilled — a past request locale cannot be recovered, and guessing risks
  misdelivery.
- (Revised) The email channel resolves the verified sign-in address on the
  side that the notification is addressed to (ADR-0068). Staff-facing notification
  mail ships as its own catalog voice under this same grammar (subject
  carries the errand, no person data in body or preview, one link, the
  preference footer), so the confirmation nudge — written for the hiring
  side from the start — finally reaches its owner reader and the
  email-excluded seat is empty. The candidate secrecy ruling above is
  unchanged.
- Adopting the HTML layer commits the project to multipart send on both paths
  and to dark-mode and client-compatibility verification as a merge condition;
  the text part remains the source of truth, so a broken HTML layer degrades to
  a complete mail rather than an empty one.
