import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import {
  ADMIN_DATABASE_URL,
  E2E_LEGAL_PORT_OFFSET,
  E2E_NOPIN_PORT_OFFSET,
  E2E_ORG_SIGNUP_PORT_OFFSET,
  E2E_SECOND_PORT_OFFSET,
} from "../helpers/db.ts";

/**
 * A deleted worktree can leave several `mw_e2e_<port>` databases behind.
 * Protect the web port and the lane offsets for each worktree whose port
 * we can resolve. If lookup fails, even a live checkout can lose an idle
 * database. The sweep skips databases with open connections at query time.
 *
 * A failed drop leaves the sweep free to try the next database. Failures
 * to list worktrees or connect to the server can stop the sweep before
 * it processes any databases.
 */

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..", "..");
const devPortsScript = join(repoRoot, "scripts", "dev-ports.mjs");

/** Ports for the databases of worktrees whose web port we could resolve. */
function liveWorktreePorts(): Map<number, string> {
  const list = execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const ports = new Map<number, string>();
  for (const line of list.split("\n")) {
    if (!line.startsWith("worktree ")) continue;
    const path = line.slice("worktree ".length);
    try {
      // dev-ports.mjs resolves the port from its cwd's checkout; run this
      // checkout's copy inside each worktree instead of duplicating the hash.
      const port = Number(
        execFileSync("node", [devPortsScript, "web"], { cwd: path, encoding: "utf8" }).trim(),
      );
      if (Number.isInteger(port)) {
        ports.set(port, path);
        // The pinless, org-signup, legal and second pinned lanes key their
        // twin databases off the same web port (helpers/db.ts) —
        // protect them for exactly as long as the worktree lives.
        ports.set(port + E2E_NOPIN_PORT_OFFSET, path);
        ports.set(port + E2E_ORG_SIGNUP_PORT_OFFSET, path);
        ports.set(port + E2E_LEGAL_PORT_OFFSET, path);
        ports.set(port + E2E_SECOND_PORT_OFFSET, path);
      }
    } catch {
      // An idle database for this checkout could be dropped. The next
      // test run can recreate it.
      console.error(`warn ${path}: could not derive its web port; not protecting a database`);
    }
  }
  return ports;
}

const keep = liveWorktreePorts();

const admin = new Client({ connectionString: ADMIN_DATABASE_URL });
await admin.connect();

let dropped = 0;
let skipped = 0;
let failed = 0;

function skip(datname: string, reason: string): void {
  skipped++;
  console.log(`skip ${datname}: ${reason}`);
}

try {
  const { rows } = await admin.query<{ datname: string; conns: string }>(
    `SELECT d.datname,
            (SELECT count(*) FROM pg_stat_activity a WHERE a.datname = d.datname) AS conns
       FROM pg_database d
      WHERE d.datname LIKE 'mw_e2e\\_%'
      ORDER BY d.datname`,
  );
  for (const { datname, conns } of rows) {
    const match = /^mw_e2e_(\d+)$/.exec(datname);
    if (!match) {
      skip(datname, "not the mw_e2e_<port> shape — unclassifiable, leaving it");
      continue;
    }
    const port = Number(match[1]);
    const worktree = keep.get(port);
    if (worktree) {
      skip(datname, `belongs to live worktree ${worktree}`);
      continue;
    }
    if (Number(conns) > 0) {
      skip(datname, `${conns} open connection(s)`);
      continue;
    }
    try {
      // Interpolation is safe: the regex above proves the exact name shape.
      await admin.query(`DROP DATABASE "${datname}"`);
      dropped++;
      console.log(`dropped ${datname} (no worktree on port ${port})`);
    } catch (err) {
      failed++;
      console.error(`skip ${datname}: drop failed — ${(err as Error).message.split("\n")[0]}`);
    }
  }
} finally {
  await admin.end();
}

console.log(
  `e2e-db-sweep: dropped ${dropped} database(s), skipped ${skipped}` +
    (failed ? `, ${failed} failed` : ""),
);

// Individual drop failures count in the summary and leave the exit code at zero.
process.exit(0);
