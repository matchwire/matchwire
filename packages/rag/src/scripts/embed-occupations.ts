import { pathToFileURL } from "node:url";
import {
  type AnyDb,
  closeDb,
  type EmbedOccupationTexts,
  getDb,
  reembedOccupations,
} from "@matchwire/db";
import { EMBEDDING_MODEL, embedTexts, embeddingConfigured } from "../embed";

const SECOND_MS = 1000;

/**
 * Seed / catch-up fill of occupation embeddings: every occupation
 * row without an embedding gets one from its own material, through the db
 * choke `reembedOccupations`, with the rag embedder (`embedTexts`,
 * `EMBEDDING_MODEL`). Lives on the rag side because `@matchwire/db` cannot
 * import the embedder (the dependency points the other way).
 *
 * Runs in development and in deployment, after `import-occupations` — the
 * one line the import prints. CI never runs it: the integration tests drive
 * the choke with a fake embedder. Without an API key the run refuses in one
 * line rather than reporting zero rows — the same `embeddingConfigured`
 * judgement `embedTexts` itself applies.
 */

export interface EmbedOccupationsDeps {
  env: { OPENAI_API_KEY?: string; EMBEDDING_MODEL?: string };
  db: () => AnyDb;
  embed: EmbedOccupationTexts;
  model: string;
  log: (line: string) => void;
  error: (line: string) => void;
}

/** The run, seams injected; returns the process exit code. */
export async function runEmbedOccupations(deps: EmbedOccupationsDeps): Promise<number> {
  if (!embeddingConfigured(deps.env)) {
    deps.error(
      "embed-occupations: OPENAI_API_KEY is not set — the occupation embeddings stay empty until it is " +
        "(a keyless deployment keeps the rows; re-run this command once the key exists)",
    );
    return 1;
  }
  const startedAt = Date.now();
  const { embedded } = await reembedOccupations(deps.db(), {
    where: "missing",
    embed: deps.embed,
    model: deps.model,
  });
  const elapsedMs = Date.now() - startedAt;
  const seconds = (elapsedMs / SECOND_MS).toFixed(1);
  deps.log(`embed-occupations: embedded ${embedded} occupations with ${deps.model} in ${seconds}s`);
  return 0;
}

async function main(): Promise<void> {
  try {
    process.exitCode = await runEmbedOccupations({
      env: process.env,
      db: getDb,
      embed: embedTexts,
      model: EMBEDDING_MODEL,
      log: (line) => console.log(line),
      error: (line) => console.error(line),
    });
  } finally {
    await closeDb();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
