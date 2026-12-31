import { loadEdition } from "@matchwire/edition";

/**
 * Boot parity for the integration lane: production resolves the edition
 * BEFORE the first request (`entry.server.tsx` side-effect-imports
 * `edition.server`), and edition reads hard-error on an undecided state by
 * design. Loader/action integration tests therefore start from a DECIDED
 * edition: community, pinned with an empty env — never trusting the
 * developer's shell (the ADR-0125 posture). Suites that exercise EE
 * behavior reset and reload explicitly; the forks pool isolates each test
 * file in its own process, so state never leaks across files.
 */
await loadEdition({ env: {} });
