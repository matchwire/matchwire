import {
  E2E_LEGAL_DATABASE_NAME,
  E2E_LEGAL_DATABASE_URL,
  E2E_NOPIN_DATABASE_NAME,
  E2E_NOPIN_DATABASE_URL,
  E2E_ORG_SIGNUP_DATABASE_NAME,
  E2E_ORG_SIGNUP_DATABASE_URL,
  E2E_SECOND_DATABASE_NAME,
  E2E_SECOND_DATABASE_URL,
} from "./helpers/db.ts";
import { startEmbeddingsStub } from "./helpers/embeddings.ts";
import { prepareE2eDatabase } from "./helpers/prepare-db.ts";

/**
 * Prepare the dedicated e2e databases (the pinned lane's, and the port-keyed
 * twins of the pinless, org-signup, legal and second pinned lanes)
 * through the same idempotent function as
 * the standalone `db:prepare` step, then start the deterministic embeddings
 * stub reached through `OPENAI_BASE_URL`. The returned function tears down
 * the stub after the run.
 */
export default async function globalSetup(): Promise<() => Promise<void>> {
  await prepareE2eDatabase();
  await prepareE2eDatabase({ name: E2E_NOPIN_DATABASE_NAME, url: E2E_NOPIN_DATABASE_URL });
  await prepareE2eDatabase({
    name: E2E_ORG_SIGNUP_DATABASE_NAME,
    url: E2E_ORG_SIGNUP_DATABASE_URL,
  });
  await prepareE2eDatabase({ name: E2E_LEGAL_DATABASE_NAME, url: E2E_LEGAL_DATABASE_URL });
  await prepareE2eDatabase({ name: E2E_SECOND_DATABASE_NAME, url: E2E_SECOND_DATABASE_URL });

  const embeddingsStub = await startEmbeddingsStub();
  return () => new Promise((resolve) => embeddingsStub.close(() => resolve()));
}
