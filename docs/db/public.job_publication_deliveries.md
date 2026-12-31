# public.job_publication_deliveries

## Description

The delivery receipts — what one destination (Google's Indexing API, IndexNow) was told about one `public_version` of one job URL. One row per (destination, job, version), so each destination keeps its own record and neither reads the other's. `status` is where the receipt stands and `last_outcome` what the last attempt met; `accepted` means the destination took the notification, never that anything was indexed or removed. No FK to `jobs`, like the outbox it reconciles against: a receipt for a deleted job's tombstone must be writable. The organization FK cascades (the organization ruling). No URL, body, person, key, token or response body — ids, a version, vocabulary words, a count and instants only. Written ONLY through `job-publication-delivery.ts`; nothing in the product reads it.

## Columns

| Name | Type | Default | Nullable | Children | Parents | Comment |
| ---- | ---- | ------- | -------- | -------- | ------- | ------- |
| destination | text |  | false |  |  |  |
| job_id | uuid |  | false |  |  | No FK to `jobs` on purpose: a tombstone's receipt outlives its job. |
| public_version | integer |  | false |  |  |  |
| organization_id | uuid |  | false |  | [public.organizations](public.organizations.md) |  |
| notification | text |  | false |  |  | What the notification said about the URL, decided from the read at the attempt. |
| status | text |  | false |  |  |  |
| last_outcome | text |  | true |  |  |  |
| attempts | integer | 0 | false |  |  |  |
| next_attempt_at | timestamp with time zone |  | true |  |  | Set exactly while `pending`: the DB-clock instant the next attempt may start. |
| accepted_at | timestamp with time zone |  | true |  |  | Set exactly when `accepted`. |
| created_at | timestamp with time zone | clock_timestamp() | false |  |  |  |
| updated_at | timestamp with time zone | clock_timestamp() | false |  |  |  |

## Constraints

| Name | Type | Definition |
| ---- | ---- | ---------- |
| job_publication_deliveries_accepted_check | CHECK | CHECK (((status = 'accepted'::text) = (accepted_at IS NOT NULL))) |
| job_publication_deliveries_attempts_check | CHECK | CHECK ((attempts >= 0)) |
| job_publication_deliveries_destination_check | CHECK | CHECK ((destination = ANY (ARRAY['google_indexing'::text, 'indexnow'::text]))) |
| job_publication_deliveries_notification_check | CHECK | CHECK ((notification = ANY (ARRAY['updated'::text, 'removed'::text]))) |
| job_publication_deliveries_outcome_check | CHECK | CHECK ((last_outcome = ANY (ARRAY['accepted'::text, 'accepted_key_pending'::text, 'rate_limited'::text, 'server_error'::text, 'rejected'::text, 'unauthorized'::text, 'page_unconfirmed'::text, 'url_refused'::text]))) |
| job_publication_deliveries_pending_check | CHECK | CHECK (((status = 'pending'::text) = (next_attempt_at IS NOT NULL))) |
| job_publication_deliveries_status_check | CHECK | CHECK ((status = ANY (ARRAY['pending'::text, 'accepted'::text, 'unneeded'::text, 'superseded'::text, 'failed'::text]))) |
| job_publication_deliveries_version_check | CHECK | CHECK ((public_version > 0)) |
| job_publication_deliveries_organization_id_organizations_id_fk | FOREIGN KEY | FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE |
| job_publication_deliveries_pk | PRIMARY KEY | PRIMARY KEY (destination, job_id, public_version) |

## Indexes

| Name | Definition |
| ---- | ---------- |
| job_publication_deliveries_pk | CREATE UNIQUE INDEX job_publication_deliveries_pk ON public.job_publication_deliveries USING btree (destination, job_id, public_version) |
| job_publication_deliveries_org_idx | CREATE INDEX job_publication_deliveries_org_idx ON public.job_publication_deliveries USING btree (organization_id) |
| job_publication_deliveries_accepted_idx | CREATE INDEX job_publication_deliveries_accepted_idx ON public.job_publication_deliveries USING btree (destination, accepted_at) WHERE (status = 'accepted'::text) |
| job_publication_deliveries_pending_idx | CREATE INDEX job_publication_deliveries_pending_idx ON public.job_publication_deliveries USING btree (destination, next_attempt_at) WHERE (status = 'pending'::text) |

## Relations

```mermaid
erDiagram

"public.job_publication_deliveries" }o--|| "public.organizations" : ""

"public.job_publication_deliveries" {
  text destination
  uuid job_id
  integer public_version
  uuid organization_id FK
  text notification
  text status
  text last_outcome
  integer attempts
  timestamp_with_time_zone next_attempt_at
  timestamp_with_time_zone accepted_at
  timestamp_with_time_zone created_at
  timestamp_with_time_zone updated_at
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
