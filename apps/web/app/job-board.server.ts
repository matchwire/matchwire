import {
  getDb,
  type JobBoardEntry,
  type JobLedgerRow,
  type JobSwitcherRow,
  listJobBoardGroups,
  listJobLedgerRows,
  listJobSwitcherRows,
} from "@matchwire/db";
import type { DisclosureContext } from "@matchwire/schema";

/**
 * Job-board data source: a read model with three groups, stagnation evidence, and pending-decision counts.
 * `@matchwire/db` choke points classify and aggregate; the UI owns prose, while the read model returns facts only.
 */
export type { JobBoardEntry };

export async function loadJobBoardGroups(
  context: DisclosureContext,
  viewerPersonId: string,
): Promise<JobBoardEntry[]> {
  return await listJobBoardGroups(getDb(), context, { side: "staff", personId: viewerPersonId });
}

/** Data source for the detailed ledger rows: every column but this week's numbers, which the report's reads supply. */
export async function loadJobLedgerRows(
  context: DisclosureContext,
  viewerPersonId: string,
): Promise<JobLedgerRow[]> {
  return await listJobLedgerRows(getDb(), context, { side: "staff", personId: viewerPersonId });
}

/** Data source for the job switcher's thin rows — the ledger's set and order, marker included. */
export async function loadJobSwitcherRows(
  context: DisclosureContext,
  viewerPersonId: string,
): Promise<JobSwitcherRow[]> {
  return await listJobSwitcherRows(getDb(), context, { side: "staff", personId: viewerPersonId });
}
