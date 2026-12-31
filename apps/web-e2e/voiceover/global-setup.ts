import { withDb } from "../helpers/db.ts";
import { startEmbeddingsStub } from "../helpers/embeddings.ts";
import { prepareE2eDatabase } from "../helpers/prepare-db.ts";

/**
 * The pinned lane's database, emptied, with the one organization the walks
 * sign into. Staff 2FA is off so a password sign-in lands on the product.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  await prepareE2eDatabase();
  await withDb((client) =>
    client.query(
      "INSERT INTO organizations (name, require_staff_two_factor) VALUES ('matchwire walk', false)",
    ),
  );
  const embeddingsStub = await startEmbeddingsStub();
  return () => new Promise((resolve) => embeddingsStub.close(() => resolve()));
}
