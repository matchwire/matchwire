import { afterEach, describe, expect, it } from "vitest";
import { getExtension } from "../registry";
import { loadInlineEdition, resetEditionState } from "../testing";
import { editionMetadataSlot, type MigrationJournal, migrationJournalSlot } from "./metadata";

const METADATA = { name: "@matchwire/slots-metadata-test", version: "0.0.1" };

afterEach(() => {
  resetEditionState();
});

describe("editionMetadataSlot", () => {
  it("is a stable production slot: the id, and the Symbol.for key a separately bundled copy derives too", () => {
    expect(editionMetadataSlot.id).toBe("edition-metadata");
    expect(editionMetadataSlot.key).toBe(Symbol.for("matchwire.edition.slot:edition-metadata"));
  });
});

describe("migrationJournalSlot", () => {
  it("is a stable production slot: the id, and the Symbol.for key a separately bundled copy derives too", () => {
    expect(migrationJournalSlot.id).toBe("migration-journal");
    expect(migrationJournalSlot.key).toBe(Symbol.for("matchwire.edition.slot:migration-journal"));
  });

  it("hands back the migration proof registered by a module", async () => {
    const through = 1_700_000_000_000;
    const journal: MigrationJournal = {
      table: "ee.migrations",
      through,
      compatibility: {
        version: 1,
        previousRelease: "v1.0.0",
        count: 2,
        digests: ["b".repeat(64)],
        ownedSchemas: [],
        entries: [
          {
            when: through,
            hash: "a".repeat(64),
            relations: [{ name: "ee.item", kind: "r", columns: ["id"] }],
            retired: [],
          },
        ],
      },
    };
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(migrationJournalSlot, journal);
    });
    expect(getExtension(migrationJournalSlot)).toBe(journal);
  });
});
