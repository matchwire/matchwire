import { occupations } from "../schema";
import type { AnyDb } from "../transaction";

/**
 * The rows a test's hard-coded occupation numbers need before a save choke
 * will store them: the chokes refuse a number that names no row
 * (`requireOccupationRows`), and the harness empties `occupations` before
 * every test, so a fixture that saves `{ id: "0000…005e" }` through
 * `createCandidateProfile` / `saveCandidateProfile` / `createJobPosting` /
 * `saveJobPosting` seeds the row first. User-added shape by default:
 * `esco_uri` NULL, the four names = `name ?? id`, tidied now (so the row
 * also counts as suggestible where a test reads suggestions); pass
 * `escoUri` where a test counts the user-added rows and the fixture must
 * read as a dictionary row instead. An id already present is left alone;
 * an empty list writes nothing.
 */
export async function seedOccupationRows(
  db: AnyDb,
  refs: readonly { id: string; name?: string; escoUri?: string }[],
): Promise<void> {
  const seen = new Set<string>();
  const values = [];
  for (const ref of refs) {
    if (seen.has(ref.id)) continue;
    seen.add(ref.id);
    const name = ref.name ?? ref.id;
    values.push({
      id: ref.id,
      ...(ref.escoUri === undefined ? {} : { escoUri: ref.escoUri }),
      nameEn: name,
      nameJa: name,
      nameZhHans: name,
      nameZhHant: name,
      normalizedAt: new Date(),
    });
  }
  if (values.length === 0) return;
  await db.insert(occupations).values(values).onConflictDoNothing({ target: occupations.id });
}
