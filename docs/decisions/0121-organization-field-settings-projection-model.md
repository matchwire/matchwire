# 0121 — Organization field-settings projection model

Status: Accepted (2026-07-25); retired 2026-08-19, the retirement
decided in 0183

## What was removed

Per-organization field settings: one deviation-only jsonb document per
organization (`organization_field_settings`) in which an absent key meant
canonical behaviour, and whose entries could only add `hidden` or `required`
on top of the canonical contract and the statutory publish floor, never relax
either. `resolveFieldPolicy` expanded it into a `{ visible, required }` map
that the job editor, the publish gate's overlay and the employer-side
projection of candidate profiles read; on the candidate side the policy was a
projection for the employer in scope, never a gate on the candidate's own
write. The schema contract, the choke pair and the table left the
tree on 2026-08-19, and the v1 MCP contract dropped its two
ride-along fields.

## What picks it up

0183 holds the decision to retire the mechanism whole: an organization's form
shows the canonical fields, and the statutory publish floor is the only
requiredness. A field-level choice, if one is ever needed, is instance-level
and owned by the self-host operator, as 0183 says. A sweep over `apps` and
`packages` keeps the mechanism's outward names out of the source.

## How to bring it back

Through a new decision that answers 0183, not by restoring this one: the v1
MCP contract no longer carries the fields, and the migrations after retirement do
not carry the table. The former design and its alternatives are in git history
before 2026-08-19.
