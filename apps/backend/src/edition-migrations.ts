import { type AnyDb, waitForMigrations } from "@matchwire/db";
import {
  editionMetadataSlot,
  getExtension,
  hasExtension,
  migrationJournalSlot,
} from "@matchwire/edition";

/**
 * The loaded edition's own migration gate — the second half of the wait the
 * worker already performs for the core chain (MATCHWIRE-WORKER-4F).
 *
 * `pnpm db:migrate` applies the core journal first and each later package's
 * after it, and only the `backend` service runs it (`railway/backend.json`);
 * the `worker` service deploys alongside with no `preDeployCommand`. Waiting
 * for the core chain therefore releases the runner while a later chain may
 * still be missing, and the runner starts polling immediately: the loaded EE
 * module's recurring rows (the credit auto-replenish fires every ten minutes)
 * read that module's own tables, and against a database whose EE chain never
 * arrived that is not a startup blip but a permanent error every ten minutes
 * for as long as the environment lives (MATCHWIRE-WORKER-4C). The gate turns both shapes into
 * what they are: a wait while the migrating service catches up, and a boot
 * that fails loudly at the deadline when it never will.
 *
 * Community (no module, slot unregistered) waits for nothing — there is no
 * second journal — and the boot is unchanged.
 */
export async function waitForEditionMigrations(db: AnyDb): Promise<void> {
  if (!hasExtension(migrationJournalSlot)) return;
  const journal = getExtension(migrationJournalSlot);
  const name = hasExtension(editionMetadataSlot)
    ? getExtension(editionMetadataSlot).name
    : "edition";
  await waitForMigrations(db, { name, ...journal }, { logger: console });
}
