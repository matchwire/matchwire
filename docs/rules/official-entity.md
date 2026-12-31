# The official entity's JSON-LD

- The official entity is the operator under the marketing site's `@id`s. The
  app emits its JSON-LD only on the official origin, decided in the loader,
  because a self-hosted deployment must never claim to be the operator. Every
  docs page emits it (ADR-0244).
- Every value is a transcription of the site ledger held in
  `apps/web/app/official-entity.ts`; write no value of your own beside it.
  The legal name arrives only as the official deployment's
  `MW_OFFICIAL_LEGAL_NAME`, never as a literal in the tree (ADR-0244).
