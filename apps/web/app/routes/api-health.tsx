import { getDb } from "@matchwire/db";
import { getEdition } from "@matchwire/edition";
import { sql } from "drizzle-orm";
import { deployedCommit } from "../deployed-commit";

/**
 * Probe database reachability independently of product pages. The endpoint is
 * anonymous and exposes no organization data or connection-error details.
 * Both answers name the deployed commit and the edition this process booted
 * as (`community` or `ee`, decided before the first request): identity does
 * not depend on the database, and the edition is what a local `just ee-dev`
 * checkout or a deployment smoke reads to prove which build is answering.
 */
export async function loader() {
  const commit = deployedCommit(process.env);
  const edition = getEdition();
  try {
    await getDb().execute(sql`select 1`);
    return Response.json({ status: "ok", commit, edition });
  } catch (error) {
    // Keep details in server logs and return a fixed, non-sensitive body.
    console.error("GET /api/health: web→DB probe failed", error);
    return Response.json({ status: "error", commit, edition }, { status: 503 });
  }
}
