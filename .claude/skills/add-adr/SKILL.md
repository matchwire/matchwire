---
name: add-adr
description: Record an architecture decision using the target repository's index to choose the record, number and status.
argument-hint: [decision title]
disable-model-invocation: false
---

1. **Identify the decision before writing.** Read the target repository's
   `AGENTS.md`, `docs/decisions/README.md` and relevant records. Determine
   who owns the decision and which procedure applies. For a move or split,
   consult both indexes and the source record. If an index is missing or
   a required fact, status or instruction is unclear, stop before writing
   and report what you need.
2. **Choose the record.**
   - For a revision, rewrite the existing record in place under its number.
   - For a move or split, keep the source number and use each index to
     determine the status and destination number. When a private record
     inherits a public number, record the public status there as the
     destination index directs. Keep private reasons in the private record.
   - If another repository owns a new decision, refer the author there
     and stop without creating a local record.
   - Allocate a number only for a new decision owned here. Use the
     numbering procedure and command in the local index.
3. **Align the record and its index entry.** Follow the local format and
   status conventions. Explain the context, decision, rationale, alternatives
   and consequences so a reader can understand the decision without a tracker.
   Give a real alternative and explain why it lost. Omit time-sensitive
   phrasing and snapshots of paths, markup and pinned versions. For a
   transfer, retain only what the source index requires in the original
   record.
4. **Place each resulting rule** in the document identified by
   `docs/README.md` §Document kinds so readers can follow the rule
   on its own. Keep the rationale in the ADR and the rule out of it.
5. **Regenerate affected outputs** only when a changed file is an input
   to a generator. Use the target repository's instructions.
