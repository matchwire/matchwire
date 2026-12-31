# 0158 — Employer-facing candidate avatars are full-disclosure-only server-rendered rasters

Status: Accepted (2026-08-07)

## Context

ADR-0157 seated candidate avatars as self-display-only person settings and
recorded the conditions for ever showing one to a selecting party: a
dedicated disclosure adjudication, plus a server-side re-encode lane as a
hard precondition — the stored original is client-produced bytes whose
threat surface was acceptable only while its sole audience was its owner.
Showing avatars to employers for the first time makes both conditions
applicable. The disclosure side is constrained by the written rules already in
force: the anonymous face drops the `basics` PII block whole (ADR-0067 rule
3), a face photo is a direct identifier and a protected-attribute proxy —
the same classification that keeps `basics.image` unmodeled (ADR-0093,
ADR-0157) — full-granularity data is hidden below full, never degraded
(ADR-0067 rule 4), and the disclosure vocabulary is a fixed three-value
ladder with no intermediate steps.

## Decision

- **Full disclosure only, by construction.** The avatar is full-granularity
  identity data: it renders only where the candidate's REAL NAME renders —
  the identified arm of an identity view carries the avatar seat, and an
  anonymous arm has no seat in its type. No blurred, pixelated, or shrunken
  variant exists at any level (rule 4: hide, never degrade). Employer reads
  are intra-organization full-by-construction, so the v1 gate is satisfied
  by riding the identified identity block, and any future anonymous surface
  is born avatar-free structurally. Same-organization reads append no
  `disclosure_events` row (ADR-0067 rule 1).
- **Employers receive server-rendered rasters ONLY.** A second person seat,
  `avatar_display_ref`, names a worker-generated square JPEG re-encode of
  the original (`person_avatar:render_display`, enqueued in the same
  transaction as every `avatar_ref` swap, which also clears the display seat
  so a raster never outlives the original it derives from). Employer-facing
  code paths presign the display seat exclusively; the client-produced
  original stays deliverable to its owner only (ADR-0157 unchanged). While
  the display seat is NULL — render pending, budget spent, or no avatar —
  employer surfaces show the initials chip: deny-by-default, no status
  vocabulary, nothing polls the lane.
- **Hostile-byte decode is sandboxed in a disposable child process.** The
  only decode of client-produced bytes in the system happens in the render
  worker, and there inside a spawned child program: the native decoder can
  crash outright (measured SIGSEGV on malformed bodies whose signature and
  header pass the upload sniff), and a crash must cost one retry attempt —
  surfaced as an ordinary thrown error — never the worker process and its
  other jobs. A spent retry budget leaves the initials chip (fail-closed).
- **Two-object lifecycle, fail-closed.** Replacement reclaims both previous
  objects best-effort (the nightly run as backstop); user-visible removal deletes
  display-then-original before clearing both refs in one swap (a failed
  delete keeps the refs); erasure pushes both refs through the same
  in-transaction storage edge; the nightly `storage:sweep_unnamed_files`
  (ADR-0092) keeps under `avatars/` exactly what the two columns name, so
  settle-race losers and replacement residue go without anyone acting.

This decision satisfies ADR-0157's preconditions and revises its
"self-display only" scope in place; the original's own storage, upload
validation, and owner-only delivery are unchanged.

## Alternatives considered

- **Show a degraded (blurred/shrunken) avatar on anonymous faces** —
  rejected: ADR-0067 rule 4 is deliberate (deterministic hiding over
  probabilistic degrading); a "recognizably human but obscured" face is a
  de-anonymization channel and would create the intermediate disclosure step
  the three-value vocabulary refuses.
- **Re-encode in place, keeping one column** — rejected: "is the current
  ref a server raster?" becomes an inference from key shape — a weak
  invariant. A second column makes "employer surfaces presign the display
  column only" visible at compile and review time (the `thumbnail_ref`
  precedent).
- **Synchronous re-encode in the web tier** — rejected: native image
  dependencies are banned from the web runtime, and a
  decode of hostile bytes in a serving process is exactly the exposure this
  lane exists to remove.
- **A render status column (queued/processing/ready/failed)** — rejected:
  no surface has an obligation to show render state and nothing polls it;
  display-NULL-means-initials already encodes the only fact that matters.
  The thumbnail lane's status vocabulary exists because its tray UI shows
  state — no such story here.
- **In-process decode with try/catch** — rejected by measurement: the
  native decoder terminates the process on crafted input instead of
  throwing, so an authenticated user could crash-loop the worker fleet with
  one upload; the child-process boundary converts that into a bounded,
  ordinary job failure.

## Consequences

- Candidates gain employer-side presence exactly where their name already
  stands; anonymous-by-type surfaces can never regress into showing faces.
- Every future avatar surface inherits a one-line integration: presign the
  display seat, fall back to initials — no new disclosure reasoning, no new
  lifecycle edges. Row-level chips (pools, pipelines, messages) become pure
  rendering changes.
- The render lane adds the repository's first hostile-input decode sandbox;
  future lanes that must decode user bytes should reuse the child-process
  posture rather than trusting a native decoder's error path.
- Cost of the split seat: one extra nullable column, one worker task, and a
  render-latency window in which employers see initials after every upload —
  accepted as the price of never serving client-produced bytes to a second
  audience.
