import { declareExtensionSlot, type ExtensionSlot } from "./slot";

/** What an EE module registers about itself. */
export interface EditionMetadata {
  name: string;
  version: string;
}

/**
 * Registered by the EE module's `register(registry, host)`; its presence is
 * what flips the detected edition to `"ee"` (see ../loader.ts).
 */
export const editionMetadataSlot: ExtensionSlot<EditionMetadata> =
  declareExtensionSlot("edition-metadata");

/**
 * Where an EE module's own drizzle migrations are recorded, and how far the
 * loaded build expects them to have run.
 *
 * `pnpm db:migrate` applies one journal per package, core first, each against
 * its own bookkeeping table. Only the `backend` service migrates, and the
 * `worker` service deploys beside it without a `preDeployCommand`, so the
 * worker gates its boot on the core journal before it touches a core table
 * (MATCHWIRE-WORKER-4F). It cannot gate on a later journal the same way: that
 * journal belongs to the EE module, which the AGPL core must never import
 * (docs/decisions/0037). So the module supplies its journal
 * as data through this slot.
 */
export interface MigrationJournal {
  /** The bookkeeping table, qualified as `schema.table`. */
  table: string;
  /** `when` of the last entry in the loaded module's journal. */
  through: number;
  /** Required for a consolidated journal. The host validates this data before reading any table. */
  compatibility?: {
    version: 1;
    previousRelease: string;
    count: number;
    digests: string[];
    ownedSchemas: string[];
    entries: {
      when: number;
      hash: string;
      relations: {
        name: string;
        kind: "r" | "p" | "v" | "m";
        columns: string[];
        retiredColumns?: string[];
      }[];
      retired: string[];
    }[];
  };
}

/**
 * Migration-journal slot. Unregistered (community): nothing outside the core
 * journal exists to wait for, and the worker's boot gate is what it has always
 * been. Registered: the worker also waits for that journal before starting the
 * runner, so an edition-gated task body never opens against half a schema.
 */
export const migrationJournalSlot: ExtensionSlot<MigrationJournal> =
  declareExtensionSlot("migration-journal");
