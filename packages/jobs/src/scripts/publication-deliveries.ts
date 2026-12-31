import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  type AnyDb,
  closeDb,
  getDb,
  JOB_PUBLICATION_DELIVERIES_MAX_LIMIT,
  listDueJobPublicationDeliveries,
  requeueFailedJobPublicationDeliveries,
  summarizeJobPublicationDeliveries,
} from "@matchwire/db";
import {
  type JobPublicationDeliveryDestination,
  jobPublicationDeliveryDestinationSchema,
  UUID_PATTERN,
} from "@matchwire/schema";
import { PUBLICATION_DESTINATIONS } from "../publication-deliver";
import { publicationDeliveryGate } from "../publication-delivery-rules";
import type { PublicationDestination } from "../publication-destination";

/**
 * The operator's view of the publication delivery, and the way back for a
 * notice it gave up on (ADR-0251).
 *
 *   pnpm --filter @matchwire/jobs publication-deliveries status
 *   pnpm --filter @matchwire/jobs publication-deliveries requeue --destination <name> [--job <id>]
 *
 * `status` prints, per destination: whether it would send from THIS
 * environment (and, when not, the one thing that is missing — by name, never
 * a value), the receipts by status, how many jobs it is owed now, how long
 * the oldest waiting receipt has waited, and every receipt it gave up on.
 * `requeue` returns given-up receipts to waiting; the worker's next fire
 * retries them. Neither prints a key, a credential, a token or a URL.
 */

const DESTINATIONS = jobPublicationDeliveryDestinationSchema.options;

const USAGE =
  "usage: pnpm --filter @matchwire/jobs publication-deliveries status\n" +
  "       pnpm --filter @matchwire/jobs publication-deliveries requeue " +
  `--destination <${DESTINATIONS.join("|")}> [--job <job id>]`;

export type PublicationDeliveriesCommand =
  | { verb: "status" }
  | { verb: "requeue"; destination: JobPublicationDeliveryDestination; jobId?: string };

export function parsePublicationDeliveriesArgs(args: string[]): PublicationDeliveriesCommand {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { destination: { type: "string" }, job: { type: "string" } },
  });
  const [verb, ...rest] = positionals;
  if (rest.length > 0) throw new Error(USAGE);
  const hasOptions = values.destination !== undefined || values.job !== undefined;
  if (verb === "status" && !hasOptions) return { verb };
  const destination = jobPublicationDeliveryDestinationSchema.safeParse(values.destination);
  const isJob = values.job === undefined || UUID_PATTERN.test(values.job);
  if (verb !== "requeue" || !destination.success || !isJob) throw new Error(USAGE);
  return {
    verb,
    destination: destination.data,
    ...(values.job !== undefined && { jobId: values.job }),
  };
}

/** Whether a destination would send from this environment, as one phrase. */
async function gateOf(
  db: AnyDb,
  env: Record<string, string | undefined>,
  destination: PublicationDestination,
): Promise<string> {
  const gate = publicationDeliveryGate(env);
  if (!gate.open) return `dark (missing: ${gate.missing})`;
  const setup = await destination.setup({
    env,
    origin: gate.origin,
    // Reading the configuration makes no request; this is never called.
    fetch: () => Promise.reject(new Error("status makes no request")),
    db,
    now: new Date(),
  });
  if (setup.state === "dark") return `dark (missing: ${setup.missing})`;
  return setup.state === "ready" ? "ready" : "misconfigured";
}

function elapsed(seconds: number): string {
  const [days, hours, minutes] = [86_400, 3_600, 60].map((unit, index, units) =>
    Math.floor((seconds % (units[index - 1] ?? Number.POSITIVE_INFINITY)) / unit),
  );
  return `${days}d ${hours}h ${minutes}m`;
}

/** The lines `status` prints. */
export async function publicationDeliveriesStatus(
  db: AnyDb,
  env: Record<string, string | undefined>,
  destinations: readonly PublicationDestination[] = PUBLICATION_DESTINATIONS,
): Promise<string[]> {
  const lines: string[] = [];
  for (const destination of destinations) {
    const { counts, oldestPendingSeconds, failed } = await summarizeJobPublicationDeliveries(
      db,
      destination.name,
    );
    const owed = await listDueJobPublicationDeliveries(db, {
      destination: destination.name,
      limit: JOB_PUBLICATION_DELIVERIES_MAX_LIMIT,
    });
    const isCapped = owed.length === JOB_PUBLICATION_DELIVERIES_MAX_LIMIT;
    lines.push(
      `${destination.name}: ${await gateOf(db, env, destination)}`,
      `  receipts: ${Object.entries(counts)
        .map(([status, total]) => `${status}=${total}`)
        .join(" ")}`,
      `  owed now: ${owed.length}${isCapped ? "+" : ""}`,
      `  oldest waiting: ${oldestPendingSeconds === null ? "none" : elapsed(oldestPendingSeconds)}`,
      ...failed.map(
        (row) =>
          `  gave up: job=${row.jobId} version=${row.publicVersion} ` +
          `outcome=${row.lastOutcome ?? "none"} attempts=${row.attempts}`,
      ),
    );
  }
  return lines;
}

/** Run one command and return what it prints. */
export async function runPublicationDeliveriesCommand(
  db: AnyDb,
  env: Record<string, string | undefined>,
  command: PublicationDeliveriesCommand,
): Promise<string[]> {
  if (command.verb === "status") return await publicationDeliveriesStatus(db, env);
  const moved = await requeueFailedJobPublicationDeliveries(db, command);
  return [`${command.destination}: ${moved} receipt(s) returned to waiting`];
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--"));
  const command = parsePublicationDeliveriesArgs(argv);
  try {
    for (const line of await runPublicationDeliveriesCommand(getDb(), process.env, command)) {
      console.log(line);
    }
  } finally {
    await closeDb();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
