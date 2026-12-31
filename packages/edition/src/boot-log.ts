import type { EditionMetadata } from "./slots";
import type { Edition } from "./state";

/**
 * The ONE boot-log line contract, shared by the processes that print the line
 * at boot (apps/web's edition.server.ts, and apps/backend's server and worker
 * through edition-boot.ts). Pure formatter so the contract stays unit-testable
 * here and the consumers never fork the wording — a boot log's edition line
 * must read the same from each of them.
 */
export function formatEditionBootLog(edition: Edition, metadata?: EditionMetadata): string {
  return edition === "ee" && metadata !== undefined
    ? `edition: ee — ${metadata.name} v${metadata.version}`
    : `edition: ${edition}`;
}
