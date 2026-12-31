# 0157 — Candidate avatars are self-display-only person settings outside the profile contract

Status: Accepted (2026-08-07)

## Context

Candidates had no image avatar seat anywhere — identity chips render the
display name's first letter. That is not an accident of omission:
`basics.image` is deliberately unmodeled in the candidate profile contract
because a face-photo URL is a proxy for protected attributes, the same
indirect-discrimination posture that bans proxy search facets (ADR-0093).
JSON Resume import drops `basics.image` documented-lossy. Adding a real
avatar therefore needs a seat that cannot leak into the profile contract,
disclosure surfaces, or matching inputs.

## Decision

- **The avatar is a person SETTING**: a nullable stored-object-key column on
  `persons` (`avatar_ref`), the same shape as the time-zone/locale settings —
  never inside `resume`, no `CANDIDATE_PROFILE_VERSION` bump, written only
  through the candidate-profile write choke (`setPersonAvatarRef`, which
  atomically returns the replaced key so callers can reclaim the old object).
- **The stored ORIGINAL is self-display only.** The client-produced bytes
  behind `avatar_ref` are delivered exclusively to their owner (their shell
  chip, their settings modal). Showing candidate faces to selecting parties was a
  one-way disclosure door whose opening required a dedicated disclosure
  adjudication AND a server-side re-encode lane (delivered bytes become
  server-generated rasters) as hard preconditions. ADR-0158 is that
  decision: it satisfies both preconditions and lets employer identity
  surfaces render a worker-generated display raster (`avatar_display_ref`)
  under a full-disclosure-only gate — the original itself never gains a
  second audience.
- **The contract stays closed**: `basics.image` remains unmodeled, import
  keeps dropping it, and the JSON Resume export projection carries no image.
  Avatars never feed matching, embeddings, or any AI lane.
- **Fail-closed object lifecycle**: user-visible removal deletes the stored
  object BEFORE clearing the ref (a failed delete keeps the ref and
  surfaces an error — no silent orphans); `erasePerson` deletes the
  ref-named object through its in-transaction non-DB edge; invisible
  replacement residue (a lost best-effort delete of the previous object) is
  deleted by the worker's nightly `storage:sweep_unnamed_files` (ADR-0092),
  and the non-DB PII store registry classifies the store so unregistered
  writers cannot merge.
- **Uploads are content-verified**: magic-byte sniffing (JPEG/PNG/WebP only)
  plus header-declared dimension bounds, with the storage content type
  derived from the sniffed bytes — never from the client's file name. SVG
  (a scripting vector) and GIF are rejected.

## Alternatives considered

- **Model `basics.image` in the profile contract** — rejected: it reverses
  the ADR-0093 proxy posture and radiates into contract, export, and import
  at once; a one-way door.
- **A `person_avatars` table** — rejected: a 1:1 person setting is a
  `persons` column by precedent (time zone, locale); a table adds
  erasure/choke registrations for no gain.
- **Asynchronous worker re-encode of uploads** — rejected for self-display:
  the stored object is only ever delivered back to its owner, so the threat
  surface is self-contained; re-encode becomes mandatory the moment any
  other audience can see the image (the moment arrived — ADR-0158 added the
  re-encode lane for employer display while this self-display path stays
  re-encode-free).
- **Employer-side display in the same decision** — rejected: disclosure of
  candidate faces to selecting parties is exactly the harm ADR-0093 guards
  against; it needs its own adjudication with re-encode as a precondition
  (later taken as ADR-0158).

## Consequences

- Candidates get real avatars with initials as the permanent fallback. The
  staff realm was intentionally unchanged at first; the moment its identity
  surfaces arrived, SELF-display extended to staff on the same
  seat — one `avatar_ref`, the same `setPersonAvatarRef`/upload/remove
  chokes and validation, the same owner-only presign — rendered on the
  staff member's own header pill and their settings modal's account tab.
  Because the seat lives on the shared `persons` anchor (ADR-0098), a
  person who is both candidate and staff carries ONE avatar. Showing staff
  avatars to OTHER members (assignee/recipient chips) is the staff-realm
  audience, decided here by the same split ADR-0158 drew for employers: a
  member of the same organization receives the worker-rendered display
  raster (`avatar_display_ref`) ONLY, presigned in one batch per surface
  (`presignPersonAvatarUrls`), and never the client-produced original —
  which stays deliverable to its owner alone (the shell pill and the
  settings modal remain the only original-presigning seats). No disclosure
  adjudication sits in front of it: same-organization reads append no
  `disclosure_events` row (ADR-0067 rule 1), and no intermediate form
  (blurred, shrunken) exists (rule 4) — while the display seat is NULL
  (render pending, budget spent, storage off, no avatar) every member
  surface shows the initials chip, deny-by-default, nothing polls. The
  identity surfaces carrying it are the staff `PersonChip` seats: owner
  columns, addressee rows, the members table, the brief's owner/interviewer
  picker, the inbox and thread assignee, and the calendar's team rows;
  in-sentence narration ("{name}'s turn") keeps its honorific and carries
  no avatar.
- The magic-byte + header-dimension validation is the repository's first
  content-inspection precedent for uploads (earlier upload lanes trusted
  file names for content type); future binary-upload lanes should reuse it.
- Opening the employer-visible avatar surface was structurally forced
  through a new decision, exactly as designed: ADR-0158 carried the
  disclosure adjudication and the server-side re-encode lane. The seat
  model, upload validation, and owner-only delivery of the original decided
  here are unchanged by it.
