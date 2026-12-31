import type { Database } from "@matchwire/db";
import { sql } from "drizzle-orm";
import { type AnyToolDefinition, toolServesRealm } from "../tool";
import { productTools } from "../tools";
import type { ConfidentialJobWorld, connectTools, ToolCallResult } from "./confidential-job-world";
import {
  STAFF_ENTRANCES,
  type StaffEntrance,
  type WalkRefs,
  type WalkScene,
} from "./staff-entrance-classification";

/** The staff-side confidentiality walk's (ADR-0149) population, callers and comparison, apart from any one test file. */

export const population: readonly AnyToolDefinition[] = productTools.filter((tool) =>
  toolServesRealm(tool, "employer"),
);
export const toolNamed = new Map(population.map((tool) => [tool.name, tool]));
// A tool can also list a set without a job reference, as the proposal picker does by token.
const entrances = Object.entries(STAFF_ENTRANCES).flatMap(
  ([name, entrance]): [string, StaffEntrance][] => {
    const rows: [string, StaffEntrance][] = [[name, entrance]];
    if (entrance.kind === "reference" && entrance.setRead) {
      rows.push([name, { kind: "set_read", input: entrance.setRead }]);
    }
    return rows;
  },
);
export const rowsOf = <K extends StaffEntrance["kind"]>(kind: K) =>
  entrances.flatMap(([name, entrance]) =>
    entrance.kind === kind
      ? [[name, entrance as Extract<StaffEntrance, { kind: K }>] as const]
      : [],
  );

export const ABSENT = "00000000-0000-4000-8000-00000000dead";
export const ABSENT_REFS: WalkRefs = {
  jobId: ABSENT,
  candidacyId: ABSENT,
  slotId: ABSENT,
  threadId: ABSENT,
  agreementId: ABSENT,
};

type Seat = ConfidentialJobWorld["assignee"];
export type Call = Awaited<ReturnType<typeof connectTools>>["call"];

/** The staff callers a confidential job does not exist for: the credential's seat, and the staff member it acts as. */
export const UNSEEING_CALLERS: readonly (readonly [
  string,
  (world: ConfidentialJobWorld) => Seat | null,
  (world: ConfidentialJobWorld) => Seat,
])[] = [
  ["a member without an assignment", (world) => world.colleague, (world) => world.colleague],
  ["an admin while an assignee remains", (world) => world.admin, (world) => world.admin],
  // A key bound to nobody acts for the staff member it names.
  ["a service key bound to nobody", () => null, (world) => world.colleague],
];

/**
 * A row's inputs that name a record the scene holds, each beside the same
 * input naming ids nothing holds. An input that names none of them is
 * another shape's call: walked here it would compare nothing with nothing.
 */
export function walkedInputs(
  entrance: Extract<StaffEntrance, { kind: "reference" }>,
  scene: WalkScene,
): { input: Record<string, unknown>; absent: Record<string, unknown> }[] {
  const held = [...Object.values(scene.refs), scene.requestId].filter((ref) => ref !== ABSENT);
  const absent = entrance.inputs({ ...scene, refs: ABSENT_REFS, requestId: ABSENT });
  return entrance.inputs(scene).flatMap((input, index) => {
    const passed = JSON.stringify(input);
    return held.some((ref) => passed.includes(ref)) ? [{ input, absent: absent[index] ?? {} }] : [];
  });
}

/** Every page of a paged read, first to last — a default page is not the answer; one call for any other tool. */
export async function everyPage(
  call: Call,
  name: string,
  input: Record<string, unknown>,
): Promise<ToolCallResult[]> {
  const pages = [await call(name, input)];
  if (!("cursor" in (toolNamed.get(name)?.inputSchema ?? {}))) return pages;
  for (;;) {
    const next = pages.at(-1)?.structuredContent?.nextCursor;
    if (typeof next !== "string") return pages;
    pages.push(await call(name, { ...input, cursor: next }));
  }
}

/** One digest per table of the database: equal digests ⇔ not one row changed anywhere. */
export async function tableDigestsOf(db: Database): Promise<Record<string, string>> {
  const tables = await db.execute(
    sql`SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
        WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`,
  );
  const selects = (tables.rows as { name: string }[]).map(
    ({ name }) =>
      `SELECT '${name}' AS name, md5(coalesce(string_agg(r::text, chr(10) ORDER BY r::text), '')) AS digest FROM ${name} r`,
  );
  const result = await db.execute(sql.raw(selects.join(" UNION ALL ")));
  return Object.fromEntries(
    (result.rows as { name: string; digest: string }[]).map((row) => [row.name, row.digest]),
  );
}

/** Output fields that are the instant of the call — the only values a comparison may set aside. */
const CALL_INSTANT_FIELDS: Record<string, readonly (readonly [string, string])[]> = {
  get_employer_report_flow: [["flow", "generatedAt"]],
};

/**
 * The wire answer in a comparable form: the references the caller itself
 * passed read as one placeholder, and the named call-instant fields are set
 * aside. Nothing else is touched.
 */
export function comparable(
  tool: string,
  result: ToolCallResult,
  refs: WalkRefs | { requestId: string },
): string {
  const structured =
    result.structuredContent === undefined ? undefined : structuredClone(result.structuredContent);
  for (const [holder, field] of CALL_INSTANT_FIELDS[tool] ?? []) {
    delete (structured?.[holder] as Record<string, unknown> | undefined)?.[field];
  }
  let text = JSON.stringify({
    isError: result.isError ?? false,
    // A success renders its structured output again as text; the structured form is compared.
    content: structured === undefined ? result.content : undefined,
    structured,
  });
  for (const ref of new Set(Object.values(refs))) text = text.replaceAll(ref, "<ref>");
  return text;
}
