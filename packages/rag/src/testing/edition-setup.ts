import { loadEdition } from "@matchwire/edition";

/**
 * Boot parity for the integration lane (ADR-0131): the suites drive
 * `@matchwire/db`'s interest writer to build their worlds, and its
 * after-commit announcement reads the edition state, which hard-errors on an
 * undecided state by design. The lane therefore starts from a DECIDED
 * edition: community, pinned with an empty env — never trusting the
 * developer's shell (the ADR-0125 posture).
 */
await loadEdition({ env: {} });
