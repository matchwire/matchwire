# public.notification_deliveries

## Description

Append-only, PII-free delivery log — a kind of impression: one row per recipient × channel send decision, written by the single choke point `publishNotification` BEFORE the channel dispatches (row-first, at-least-once). Deliberately has NO payload/body column — the absence is the lock: refs and tokens only, content is rendered at read time through the disclosure gate, so consent withdrawal retro-hides content and rows survive `deletePerson` as unlinkable pseudonymous events. A sibling of `impressions`, never a replacement.  
  
Org-attributed capture: `organization_id` is the organization the notification BELONGS to (the employer side of the event — the same value the disclosure gate reads as the viewer), never the recipient's own membership, because a candidate recipient belongs to no organization. It is what an employer-face read narrows by; the recipient axis stays `recipient_token`. The dedupe ledger deliberately does NOT follow — its lock is service-global (ADR-0068).

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| id | uuid | gen_random_uuid() | false |  |  | Monthly RANGE(occurred_at) partitioned parent (ADR-0114): the partition key must be part of the PK, so `id` alone is no longer the DB-enforced unique (uuid keeps it unique in practice; the three channel attempt tables reference `id` as an opaque column, no FK — see webhook/email/push_deliveries). The partitioning itself is physical DDL drizzle cannot express — it lives in the migration. |
| provenance | text |  | false |  |  | How the event entered the system (`observed` / `provided` / `inferred`). Typed with `@matchwire/schema`'s capture enum so the column and the Zod gate cannot drift. A contract column of the capture layer (ADR-0064): the record of origin is kept even where no reader exists today — it is never dropped as a zero-reader column. |
| occurred_at | timestamp with time zone |  | false |  |  | When the event happened (vs `createdAt` = when it was recorded). |
| created_at | timestamp with time zone | now() | false |  |  |  |
| recipient_token | uuid |  | false |  |  | The recipient's opaque `subject_token` (no FK — erasure posture). |
| kind | text |  | false |  |  |  |
| channel | text |  | false |  |  |  |
| subject_kind | text |  | false |  |  |  |
| subject_ref | text |  | false |  |  | What the notification is about, by ref only (mirrors `impressions.item_ref`). |
| dedupe_key | text |  | true |  |  | Idempotency key — at most one delivery per (recipient, kind, channel, key). |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) |  |
| job_id | uuid |  | true |  |  | The job the event belongs to, resolved ONCE by `publishNotification` (a `job` subject's ref, a `candidacy`'s requisition, a `thread`'s job subject, or the fire point's `jobId` on a person subject) and NULL for events that belong to no job (organization/endpoint/module-added subjects). The webhook channel's job axis (ADR-0187): endpoints belong to jobs, so an event with no job never fans out. No FK — capture row. |
| seat_job_id | uuid |  | true |  |  | The seat an ORGANIZATION-subject or WEBHOOK_ENDPOINT-subject event is about, as the fire point handed it over (`subject.seat`): a job, or a record of agreed terms — at most one of the two, and both NULL on every other row. What a staff read of this log judges the row by (ADR-0149). Deliberately not `job_id`: that is the webhook channel's axis, and such an event reaches no job webhook (ADR-0187). No FK — capture row. |
| seat_agreement_id | uuid |  | true |  |  | The same seat when it is a record of agreed terms rather than a job — see `seat_job_id`. |
| addressed_to | text |  | true |  |  | The side the publisher addressed the notification to, as the event stated it: the candidate whom the record is about, or staff of the organization. A role and no person data. Never worked out from `recipient_token`, a membership or the kind (ADR-0068). NULL on a row published before the side was recorded. |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| notification_deliveries_addressed_to_check | CHECK | CHECK ((addressed_to = ANY (ARRAY['candidate'::text, 'staff'::text]))) |
| notification_deliveries_one_seat_check | CHECK | CHECK ((num_nonnulls(seat_job_id, seat_agreement_id) <= 1)) |
| notification_deliveries_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) |
| notification_deliveries_id_occurred_at_pk | PRIMARY KEY | PRIMARY KEY (id, occurred_at) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| notification_deliveries_id_occurred_at_pk | CREATE UNIQUE INDEX notification_deliveries_id_occurred_at_pk ON ONLY public.notification_deliveries USING btree (id, occurred_at) |
| notification_deliveries_kind_occurred_at_idx | CREATE INDEX notification_deliveries_kind_occurred_at_idx ON ONLY public.notification_deliveries USING btree (kind, occurred_at) |
| notification_deliveries_occurred_at_id_idx | CREATE INDEX notification_deliveries_occurred_at_id_idx ON ONLY public.notification_deliveries USING btree (occurred_at, id) |
| notification_deliveries_dedupe_lookup_idx | CREATE INDEX notification_deliveries_dedupe_lookup_idx ON ONLY public.notification_deliveries USING btree (recipient_token, kind, channel, dedupe_key) WHERE (dedupe_key IS NOT NULL) |
| notification_deliveries_inbox_read_idx | CREATE INDEX notification_deliveries_inbox_read_idx ON ONLY public.notification_deliveries USING btree (kind, channel, recipient_token, occurred_at) |
| notification_deliveries_organization_id_occurred_at_id_idx | CREATE INDEX notification_deliveries_organization_id_occurred_at_id_idx ON ONLY public.notification_deliveries USING btree (organization_id, occurred_at, id) |

## Triggers

| Name | Definition |
| ---- | ---------- |
| notification_deliveries_forbid_mutation | CREATE TRIGGER notification_deliveries_forbid_mutation BEFORE DELETE OR UPDATE ON public.notification_deliveries FOR EACH ROW EXECUTE FUNCTION forbid_mutation() |

## Relations

```mermaid
erDiagram

"public.notification_deliveries" }o--|| "public.organizations" : ""

"public.notification_deliveries" {
  uuid id
  text provenance
  timestamp_with_time_zone occurred_at
  timestamp_with_time_zone created_at
  uuid recipient_token
  text kind
  text channel
  text subject_kind
  text subject_ref
  text dedupe_key
  uuid organization_id FK
  uuid job_id
  uuid seat_job_id
  uuid seat_agreement_id
  text addressed_to
}
"public.organizations" {
  uuid id
  text name
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
  boolean require_staff_two_factor
  timestamp_with_time_zone first_publication_at
  uuid first_publication_job_id
  boolean publication_history_known
  text name_request_stage
  text contact_request_stage
}
```

---

> Generated by [tbls](https://github.com/k1LoW/tbls)
