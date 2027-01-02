# 0081 — Profile writes over MCP are ordinary act-as-the-person writes

Status: Accepted (2026-07-03, revised 2026-07-20)

## Context

The candidacy-shaped writes (proposals, stage moves) are about a person×job
pair, and a real job always exists on their axis. The profile write
tools (`update_candidate_profile`, `import_resume`, and the later
`save_intent`, `save_conditions`, `set_person_time_zone`) are about a PERSON,
not a person×job candidacy: there is no job to name. The question was what
authority a person-scoped write needs over MCP and whether the absence of a
job axis calls for any special construct. The person's outbound-webhook
endpoint writes (`create/update/rotate/delete_person_webhook_endpoint`) raised the same question one layer out: an endpoint sends the
person's activity trail to an external URL, so its blast radius is larger
than a profile field's.

## Decision

**A profile write over MCP is an ordinary act-as-the-person write.** The
registry checks the scope of each tool (ADR-0073). The tools `import_resume` and
`save_conditions` require `profile:write`. The tools `save_intent` and
`set_person_time_zone` require `intent:write`. A candidate OAuth token
identifies the person who authorized the connection. Every profile tool
declares `subject: required` (ADR-0105),
so the tool can write only that person's profile.

- Tool inputs keep speaking `persons.id` (the established MCP surface
  identity); the tool resolves the caller's own `subject_token` through the
  `getPersonToken` choke point and the write goes through the same
  `saveCandidateProfile` seam the profile page uses, so the screen and the
  tool have identical meaning (`save_intent` merges into the same
  `CandidateProfile`; `save_conditions` and `set_person_time_zone` are the
  same class).
- A person-scoped write needs no referent beyond the person. Capture rows
  written by these tools carry the person token and the write's origin and
  credential (ADR-0080's attribution); no job column is filled with a
  placeholder to satisfy a pair-shaped vocabulary.
- Writing a personal webhook endpoint requires `notification:write`
  and `subject: required`. Each call changes one endpoint. An SSRF guard checks each
  URL write. A circuit breaker limits failed deliveries. The person can
  rotate the secret, inspect endpoints in settings and revoke a connection.

## Alternatives considered

A job identifier would give a profile change a misleading link to one
job. Profile fields belong to the person across all of their candidacies.
A client may show the person a preview before saving.

## Consequences

- Each new profile tool declares its category and required subject and
  uses the shared save function. Each domain also handles its own risks,
  such as validating the destination of a webhook.
- A scope limits which tools a client can call. With `profile:write`
  alone, a client cannot call `save_intent`. It can still call
  `import_resume`, which replaces the whole profile and can change or
  clear job search intent. The person sees which client made each change.
- `job_id` on capture rows is always a reference when present; nothing
  joining capture to `jobs` needs to treat any value as a scope marker.
