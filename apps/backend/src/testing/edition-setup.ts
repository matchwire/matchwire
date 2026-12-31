import { loadEdition } from "@matchwire/edition";

/**
 * Boot parity for both test lanes (ADR-0131): production resolves the
 * edition BEFORE `listen` (server.ts awaits `bootEdition()`), and the `/mcp`
 * route's `createMcpServer` hard-errors on an undecided state by design.
 * Tests therefore start from a DECIDED edition: community, pinned with an
 * empty env — never trusting the developer's shell (the ADR-0125 posture).
 * Suites that exercise the EE arm reset and reload explicitly
 * (`@matchwire/edition/testing`); per-file isolation keeps state from
 * leaking across files.
 */
await loadEdition({ env: {} });
