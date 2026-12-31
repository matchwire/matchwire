import { waitForMigrations } from "@matchwire/db";
import {
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
  type MigrationJournal,
  migrationJournalSlot,
} from "@matchwire/edition";
import { loadInlineEdition, resetEditionState } from "@matchwire/edition/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { waitForEditionMigrations } from "./edition-migrations";

vi.mock("@matchwire/db", () => ({ waitForMigrations: vi.fn(async () => {}) }));

const db = { fake: "db" } as never;

const EE_JOURNAL = { table: "drizzle.__drizzle_migrations_ee", through: 1785568097337 };

/** Load an edition through the real seam — community when `register` is null. */
async function load(register: ((registry: EditionRegistry) => void) | null): Promise<void> {
  await (register === null ? loadEdition({ env: {} }) : loadInlineEdition(register));
}

afterEach(() => {
  resetEditionState();
  vi.mocked(waitForMigrations).mockReset();
});

describe("waitForEditionMigrations", () => {
  it("waits for nothing in community — there is no second journal", async () => {
    await load(null);
    await waitForEditionMigrations(db);
    expect(waitForMigrations).not.toHaveBeenCalled();
  });

  const proof: MigrationJournal["compatibility"] = {
    version: 1,
    previousRelease: "v1.0.0",
    count: 2,
    digests: ["b".repeat(64)],
    ownedSchemas: [],
    entries: [
      {
        when: EE_JOURNAL.through,
        hash: "a".repeat(64),
        relations: [{ name: "ee.item", kind: "r", columns: ["id"] }],
        retired: [],
      },
    ],
  };
  it.each([EE_JOURNAL, { ...EE_JOURNAL, compatibility: proof }])(
    "waits for the loaded module's journal, including any proof",
    async (journal) => {
      await load((registry) => {
        registry.register(editionMetadataSlot, { name: "@matchwire/ee", version: "0.0.0" });
        registry.register(migrationJournalSlot, journal);
      });
      await waitForEditionMigrations(db);
      expect(waitForMigrations).toHaveBeenCalledExactlyOnceWith(
        db,
        { name: "@matchwire/ee", ...journal },
        { logger: console },
      );
    },
  );

  it("propagates the gate's deadline throw — an EE chain that never arrives fails the boot instead of becoming a job error every ten minutes (MATCHWIRE-WORKER-4C)", async () => {
    await load((registry) => {
      registry.register(editionMetadataSlot, { name: "@matchwire/ee", version: "0.0.0" });
      registry.register(migrationJournalSlot, EE_JOURNAL);
    });
    vi.mocked(waitForMigrations).mockRejectedValueOnce(new Error("still not applied"));
    await expect(waitForEditionMigrations(db)).rejects.toThrow(/still not applied/);
  });
});
