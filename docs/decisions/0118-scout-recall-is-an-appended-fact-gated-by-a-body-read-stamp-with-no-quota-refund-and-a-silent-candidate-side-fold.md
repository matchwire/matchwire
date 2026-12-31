# 0118 — Scout recall is an appended fact gated by a body-read stamp with no quota refund and a silent candidate-side fold

Status: Accepted (2026-07-23; the recall write path and UI have since retired
with employer active outreach, ADR-0135 — nothing new is sent, so nothing new
is recalled, and the send-quota/window mechanics below are history. The
read-side canon is WITHDRAWN by ADR-0172: with no deployment there are no rows
and no writer that could add one, so the exclusion was permanently vacuous and
`scout_recalls`, the shared `threadNotRecalledSql` predicate, its
candidate-side call sites, and the `scout-recall:` advisory lock retired
together. No new read surface takes the
predicate on, and the recall rule stated below is history in the same way the
send-quota mechanics are. The write-once `first_read_at` stamp through
`markThreadRead` outlived the gate as reader-less messaging discipline until
the column, the writer, and the stamping
surfaces retired together (ADR-0196). Any future feature wanting read
receipts still revisits THIS ADR first.)

## Context

A scout send is a composite fact: an erasable message on the thread
spine (ADR-0069), an append-only `scout_received` delivery in capture — the
quota's source of truth (erasure never refunds it) — and the employer's
`interested` verb on the interest spine (ADR-0084). Employers need to retract
a mis-sent scout ("Revocable while unread, Time limited"), but none of
those spines may be rewound: deleting rows would falsify capture, and quota
refunds would make "send, watch the reaction, retract" a free read-receipt
probe. Before this decision the schema held no read fact at all —
`thread_workstates` is explicitly "never personal read markers" — so "unread"
had nothing honest to stand on.

## Decision

Four rulings, one seam (the recall module, retired with employer sending —
ADR-0135 — leaving the read predicate in the candidate-side scout reads, plus
`markThreadRead` in the messaging seam):

1. **Read = a write-once stamp by body-reading surfaces.**
   `thread_participants.first_read_at` is stamped (null → now, never updated)
   through the ONE choke `markThreadRead`, called by every surface that
   renders message BODIES — no side channel — and by nothing else: snippet-capped
   lists and notification opens never stamp. The stamp is NOT a read receipt:
   its only reader is the recall gate, and it is never exposed to the
   counterpart on any surface or API.
2. **Recall = an appended `scout_recalls` fact plus read-time folding.** The
   message, its delivery capture, and the interest verb stand untouched;
   candidate-side reads exclude a recalled thread via one shared predicate.
   The refusal vocabulary is two reasons only: `already_recalled` (the
   caller's own state) and `recall_window_closed` — ONE indistinguishable
   shape for window-expired, already-read, and candidate-responded, so a
   recall probe cannot oracle read state (the ADR-0082 stance). The window was
   env-tunable while the write path lived (its knob retired with it, ADR-0135);
   reading and recalling serialized under one per-thread advisory lock,
   first-wins.
3. **No quota refund.** The monthly counter stays derived from capture
   (delivery rows); a recalled send remains consumed and a corrected re-send
   opens a new thread and pays a fresh slot (the recalled thread stops
   counting as a `duplicate_scout_thread`). The probe economy is the abuse
   defense: each probe costs a slot and, at best, learns only "not read yet".
4. **Silent candidate-side fold, no tombstone.** A scout recalled before it
   was read leaves no fact the candidate is owed: lists drop it and direct
   access collapses into the SAME not-found as a thread that never existed.
   Already-dispatched email/push are not clawed back — the short window
   bounds that exposure, and the link lands on the indistinguishable 404.

## Alternatives considered

- **Judge "unread" without a read fact (no candidate response + window)** —
  rejected: silently-read scouts would stay recallable, making ruling B's
  "While unread" a lie. One nullable column makes it honest.
- **Infer reading from notification opens / email trackers** — rejected: no
  open-tracking exists, and an email open proves nothing about the body
  surface. Only body-rendering reads are honest.
- **`messages.recalled_at` column** — rejected: messages stay an immutable
  "sent artifact"; the recall is a separate appended fact (the
  `scout_nominations` sibling grammar), which also locks cleanly under
  choke-write coverage.
- **Refund the quota slot** — rejected: the counter is capture-derived
  (erasure-proof by design); refunds would zero the probe cost and gut the
  abuse defense.
- **Candidate-side tombstone ("Revoked")** — rejected as default: it
  discloses the employer's hesitation and is unreachable noise except via
  stale notification links; the silent fold plus bounded window is more
  honest.
- **Route recall through the decided-records undo vocabulary** — rejected:
  that ledger's undoable arm is reserved for verbs with a faithful inverse;
  recall is not one (no refund, interest verb stands).

## Consequences

- Candidates gained a protected fact class: per-participant first-read times
  existed but were structurally private — since the recall gate's removal they
  had no reader at all, and the column retired with that state permanent
  (ADR-0196). Any future feature wanting read receipts must revisit
  THIS ADR first and rebuild the fact together with its reader.
- The rider requirement on the shared exclusion predicate is withdrawn with the
  predicate itself (ADR-0172), and the stamp obligation on body-rendering
  surfaces (no side channel) retired with the stamp (ADR-0196) — while the recall
  gate lived, a missed stamp would have falsified its "While unread" premise, which
  is why the obligation was absolute for as long as a reader existed.
- Employers keep the recalled body visible as audit; a recalled-and-resent
  pair costs two slots by design.
- A candidate holding a dispatched email/push can meet a 404 within the
  window — accepted, bounded exposure.
