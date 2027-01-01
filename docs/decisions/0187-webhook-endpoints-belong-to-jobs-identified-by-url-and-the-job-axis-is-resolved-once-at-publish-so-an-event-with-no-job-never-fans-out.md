# 0187 — Webhook endpoints belong to jobs, identified by URL, and the job axis is resolved once at publish so an event with no job never fans out

Status: Accepted (2026-08-22)

## Context

ADR-0106 gave outbound webhooks their delivery discipline — thin signed
events, at-least-once with bounded retries, server-minted show-once secrets —
and attributed every endpoint to the ORGANIZATION: one `webhook_endpoints`
table keyed by `organization_id`, a `name` unique per organization, and a
channel whose only selection predicate was organization × kind. The human
face that grew on that model (`/org/webhooks`) retired to a 301 stub
once the product's settings story was rebuilt, and the 2026-08-16
gate adjudicated where the human face belongs (v9 option Y): **on the
job** — the settings tab of the job's five tabs, the GitHub
repository-webhook shape, because a webhook announces the work of one job and
a rail of organization-level pages had proven undiscoverable three times
over. An organization-wide "one endpoint for every job" ATS hook remains a
future, separate unit; the receiver can always filter on the job.

Two facts of the delivery machinery shaped the move. First, the channel's
`deliver` restored the organization from `oldestOrganizationId` — the
delivery row had no organization column when the channel was written, and
the comment remained after the addition of `organization_id`. Second,
the delivery row had no JOB column at all, and not every event can derive one
from its subject: a `job` subject is its own job, a `candidacy` and a
`thread` resolve through a join, but the PERSON-subject kinds
(`mutual_interest`; `new_candidate` until its fire point retired)
know their job only at the fire point and leave no trace of it on the row.

## Decision

1. **An endpoint belongs to ONE job.** `webhook_endpoints.job_id` is
   `NOT NULL` with `ON DELETE CASCADE` from `jobs`; `organization_id` stays
   as the tenant axis (RLS, the attempt log's organization column). The
   endpoint is identified by its URL within the job — `(job_id, url)` is the
   unique, the GitHub "Hook already exists on this repository" shape — and
   the `name` column retires (neither the mock nor GitHub has one; a column
   with zero writers is not kept). The organization-attributed rows that
   predate the move have no job to be assigned to, so the forward migration
   empties the table (the attempt log cascades; the capture rows stay) under
   the pre-launch destructive posture (the same approach as ADR-0183).
   Every verb of the choke (`packages/db/src/webhook-endpoints.ts`) resolves
   the job through the acting staff member's `jobStaffVisibilitySql`
   (ADR-0149): a confidential job's endpoints are as invisible as the job,
   and refusals stay non-leaky (`job_not_found`, `endpoint_not_found`).
2. **The job axis is resolved ONCE, at publish, and persisted.**
   `notification_deliveries.job_id` (nullable, no FK — a capture row) is
   written by `publishNotification` through one resolver
   (`resolveNotificationJobId`): a `job` subject's ref, a `candidacy`'s
   requisition, a PERSON subject's `subject.jobId` and a THREAD subject's
   `subject.jobId` as well — the fire point hands it over, and only a
   person or a thread subject may carry it (a job or candidacy subject
   resolves its job from the ref; Zod refuses the field elsewhere) — and
   `null` for organization, billing, and endpoint subjects. A thread
   subject's event is about a line of a chat — a message, an answer to
   agreed terms, a request for another job — and its fire point hands over
   the job of the period the line was written in (ADR-0149): the job the
   chat was on at the line's own stamp, and none when that period is on
   agreed terms or on no topic. The resolver reads no chat row, so a thread
   event that carries no job belongs to no job whatever the chat has turned
   to since, and an event issued again later names the job it named the
   first time. The seat an organization-subject or endpoint-subject event
   names (`subject.seat`, kept as `seat_job_id` or `seat_agreement_id`) is
   not this axis: it is what a staff read of the delivery log judges the row
   by (ADR-0149), the resolver never reads it, and such an event reaches no
   webhook whatever seat it names. The webhook channel's `participates` runs the same resolver on
   the event and `deliver` reads the persisted value; for a person or a
   thread subject both are the value the event itself carries, and for a
   job or a candidacy the ref does not move, so the two answers
   cannot diverge, and the `oldestOrganizationId` seam leaves the channel.
3. **An event with no job never reaches a webhook.** `participates` answers
   `false` when the resolver yields `null`, so such an event accrues no
   `channel = 'webhook'` capture row and no attempt row. The kinds a webhook
   can ever carry are therefore the DERIVED set
   `jobScopedNotificationKinds()` (a job/candidacy/thread subject, or a
   person kind flagged `jobScoped`; a kind a loaded module added counts by
   the same rule), never the whole vocabulary: a `kinds`
   filter naming an organization or billing kind is refused
   (`kind_not_job_scoped`) rather than silently subscribed, and the ATS
   integration page lists those kinds as never delivered so silence is never
   mistaken for omission. A NEW subscription is narrower still: a kind whose
   fire point retired never comes again, so the offer and the input gate read
   `subscribableJobScopedNotificationKinds()` — the job-scoped set minus
   kinds marked `dormant: true` in `NOTIFICATION_KIND_MAP`. Both definitions
   live in [notification.ts](../../packages/schema/src/notification.ts).
   Delivery and stored filters keep the full job-scoped set so an existing
   endpoint stays readable when a kind leaves the picker. An event that has a job
   reaches that job's endpoint only when the delivery log serves its row to
   every reader of the job, because every reader of the job reads what the
   endpoint receives (ADR-0149).
4. **The payload carries `jobId`** (`WEBHOOK_EVENT_VERSION` 1.1.0, additive —
   consumers parse tolerantly per ADR-0106) so a receiver serving several
   jobs routes without a re-fetch, and the MCP v1 contract takes the
   breaking change in place under the pre-launch posture, declared in the PR
   body (the contracts README's path, the ADR-0183 precedent):
   `create_webhook_endpoint.jobId` is required, `name` is gone from every
   input and entry, `list_webhook_endpoints` filters by `jobId`, and every
   entry carries `jobId`.
5. **The human face is the job settings tab's Webhook panel**
   (`?panel=webhook`, full staff only): the job's endpoints as rows (URL,
   which kinds, Enabled/Disabled, a kebab with Edit / Regenerate secret / Delete),
   one dialog for add and edit, and the show-once secret face the dialog
   turns into after a create or a rotate. The secret appears only in the
   action's answer to that submission — never in the loader, the list, or a
   toast — and the dialog offers only subscribable job-scoped kinds
   with the existing `org:webhooks.kinds.*` labels.

## Alternatives considered

- **Organization attribution plus a target-job filter column** — the gate
  rejected it (v9): the organization page stays the undiscoverable home,
  and a nullable job axis makes "one endpoint for every job" exist today
  while the product has not designed it.
- **A nullable `job_id` so organization-wide endpoints can coexist** — the
  same objection, and the channel's predicate splits into two systems.
- **Resolving the job inside the channel by join, without a column** —
  `deliver` reads the ROW and a person subject carries no job there, so
  `mutual_interest` (the mock's headline event) could never reach a job
  webhook; persisting the axis once is the only shape where `participates`
  and `deliver` agree.
- **Keeping `name` nullable** — no writer populates the column. The URL
  identifies the endpoint within its job.
- **Offering the whole kind vocabulary in the filter** — lets a human
  subscribe to kinds that can never arrive; the derived set is the truthful
  menu, and the non-job kinds are named as such instead.
- **Minting the secret client-side (the mock's input field)** — reverses
  ADR-0106's server-minted show-once posture; the mock's field was a
  placeholder and the rotate verb covers the need.
- **A v2 tool family with `jobId` optional in v1** — optional means
  organization-wide endpoints exist, the objection above; pre-launch, the
  declared breaking change is cheaper than a parallel surface.

## Consequences

- Delivery discipline, signing, retries, auto-disable, the SSRF guard, and
  the thin payload stay exactly as ADR-0106 locked them; this ADR changes
  WHO an endpoint belongs to and WHICH events can reach it.
- `notification_deliveries.job_id` is an additive capture column; readers
  (the inbox, `list_notification_deliveries`) are unchanged. The email, push
  and SMS channels and the message digest left the `oldestOrganizationId` seam
  on 2027-01-01: each queues the organization that the delivery row carries,
  and a worker that needs the organization reads it from that row.
- `webhook_endpoint_disabled` stays an in-app-only alert to the endpoint's
  creator (ADR-0106): its subject is the endpoint, whose event holds no job
  axis, and a webhook announcing its own death is the loop the kind exists
  to avoid. The event of a job's endpoint names that job as its seat, so the
  delivery log hands the row to the staff who can see the job and to nobody
  when it names none (ADR-0149).
- Self-host operators with pre-existing organization endpoints re-register
  them per job after the migration (MCP or the settings tab); the migration's
  comment states why the table is emptied, and the migration test pins the
  empty-after shape.

**Revised 2026-10-08 — the job-scoped endpoint moved to the EE
module.** An endpoint still belongs to one job and the job axis is still
resolved once in `publishNotification`, but the table, its writers, the
channel that selects per job × kind and the settings panel are `packages/ee`'s
(journal entry 0007, with the owner FK `(job_id, organization_id) → jobs`
made two-column); the public side keeps `resolveNotificationJobId`,
`notification_deliveries.job_id`, `jobScopedNotificationKinds()` (the stored
and delivered vocabulary, which the EE module's `webhookEndpointKindsSchema`
reads) and `subscribableJobScopedNotificationKinds()` (what a new subscription
may name, which its input gate and its picker read).
