import { loadEdition } from "@matchwire/edition";

/**
 * Boot parity for both test lanes (ADR-0131): every product process resolves
 * the edition BEFORE the first write (the backend server and worker, the web
 * app, the MCP stdio start), and the five outermost writers' after-commit
 * announcements read the edition state, which hard-errors on an undecided
 * state by design. Tests therefore start from a DECIDED edition: community,
 * pinned with an empty env — never trusting the developer's shell (the
 * ADR-0125 posture). Suites that exercise a registered hook reset and reload
 * explicitly (`@matchwire/edition/testing`); per-file isolation keeps state
 * from leaking across files.
 */
await loadEdition({ env: {} });
