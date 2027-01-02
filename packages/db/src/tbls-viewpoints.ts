import { parse } from "yaml";
import { qualifiedTableName } from "./schema-tables";

/**
 * DB-free coverage of the `.tbls.yml` viewpoints (ADR-0166) — the same
 * coverage-gate shape as the erasure classification and the choke-write
 * registry: every table in the schema inventory holds a seat in exactly one
 * viewpoint besides the overview, every seat names a table that exists, and the
 * tables argued OUT of a seat sit in an explicit ledger with a reason each. Runs
 * under `pnpm test` — the PR gate — with no database and no tbls.
 *
 * `.tbls.yml` keeps the tool's own spelling (`public.x`, the one form tbls
 * accepts); this reader normalises it to the registry key form on the way in
 * (ADR-0225), so the comparison happens in one spelling.
 */

/**
 * Document every intentional omission from the database diagram. Remove an exemption when
 * the table gains a viewpoint or leaves the schema so the coverage check can still detect
 * missing entries.
 */
export const VIEWPOINT_EXEMPT: Record<string, string> = {};

/** The templates draw this viewpoint on `docs/db/README.md`. It repeats tables that sit elsewhere. */
export const OVERVIEW = "overview";

/** `docs/db/README.md` tells readers that only these tables appear in more than one diagram. */
export const VIEWPOINT_SHARED: readonly string[] = ["jobs", "persons"];

/**
 * The one spelling tbls accepts: `schema.table`, `public.` included. This
 * gate is the only DB-free reader of the file, so a seat written in the
 * registry form (`x` instead of `public.x`) has to go red HERE — the
 * normalisation below would otherwise fold it green and leave the rendering
 * workflow (which needs a database) to find it.
 */
const TBLS_TABLE_FORM = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/;

function tableList(value: unknown, where: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
    throw new TypeError(`${where}: \`tables\` must be a list of strings`);
  }
  for (const entry of value as string[]) {
    if (!TBLS_TABLE_FORM.test(entry)) {
      throw new TypeError(`${where}: \`${entry}\` is not in tbls's schema.table form`);
    }
  }
  return value as string[];
}

export interface Viewpoint {
  id: string;
  tables: string[];
}

/**
 * The viewpoints in file order, each with its top-level `tables` and every
 * `groups[].tables` in the registry key form, deduplicated and sorted.
 * A viewpoint that is not an object with an `id`, or a `tables` entry that is
 * not a string, is a hard error: the gate refuses a document whose shape it
 * cannot map rather than reading part of it.
 */
export function listViewpoints(yamlText: string): Viewpoint[] {
  const document = parse(yamlText) as { viewpoints?: unknown } | null;
  const viewpoints = document?.viewpoints;
  if (!Array.isArray(viewpoints) || viewpoints.length === 0) {
    throw new TypeError(".tbls.yml: `viewpoints` must be a non-empty list");
  }
  return (viewpoints as unknown[]).map((viewpoint) => {
    const seated = new Set<string>();
    if (typeof viewpoint !== "object" || viewpoint === null) {
      throw new TypeError(".tbls.yml: every viewpoint must be a mapping");
    }
    const { id, tables, groups } = viewpoint as {
      id?: unknown;
      tables?: unknown;
      groups?: unknown;
    };
    if (typeof id !== "string" || id.length === 0) {
      throw new TypeError(".tbls.yml: every viewpoint needs a string `id`");
    }
    for (const table of tableList(tables, `viewpoint ${id}`)) {
      seated.add(qualifiedTableName(table));
    }
    if (groups !== undefined && !Array.isArray(groups)) {
      throw new TypeError(`viewpoint ${id}: \`groups\` must be a list`);
    }
    for (const group of (groups ?? []) as unknown[]) {
      if (typeof group !== "object" || group === null) {
        throw new TypeError(`viewpoint ${id}: every group must be a mapping`);
      }
      const { name, tables: groupTables } = group as { name?: unknown; tables?: unknown };
      const where = `viewpoint ${id}, group ${typeof name === "string" ? name : "?"}`;
      for (const table of tableList(groupTables, where)) {
        seated.add(qualifiedTableName(table));
      }
    }
    return { id, tables: [...seated].sort() };
  });
}

/**
 * The five ways the seating can be wrong:
 * - `unseated` — in the inventory, in no viewpoint besides the overview, not in the exemption ledger;
 * - `repeated` — in two viewpoints besides the overview, and not in `VIEWPOINT_SHARED`;
 * - `stale` — in a viewpoint, not in the inventory (a rename or a drop left the seat behind);
 * - `exempt_seated` — in the exemption ledger AND seated, so the ledger line is a lie;
 * - `exempt_stale` — in the exemption ledger, not in the inventory: the DROP forgot the ledger line.
 */
type ViewpointGapKind = "unseated" | "repeated" | "stale" | "exempt_seated" | "exempt_stale";

export interface ViewpointGap {
  table: string;
  kind: ViewpointGapKind;
  detail: string;
}

export interface ViewpointCoverageInput {
  /** Every viewpoint, tables in registry key form (production: `listViewpoints(<.tbls.yml>)`). */
  viewpoints: readonly Viewpoint[];
  /** The schema inventory (production: `listSchemaTables()`). */
  canon: readonly string[];
  /** The exemption ledger (production: {@link VIEWPOINT_EXEMPT}). */
  exempt: Readonly<Record<string, string>>;
}

/** Empty = every table has one seat or an argued exemption, and nothing else is seated. */
export function findViewpointGaps(input: ViewpointCoverageInput): ViewpointGap[] {
  const universe = new Set(input.canon);
  const seated = new Set(input.viewpoints.flatMap((viewpoint) => viewpoint.tables));
  const diagrams = input.viewpoints.filter((viewpoint) => viewpoint.id !== OVERVIEW);
  const exempt = new Set(Object.keys(input.exempt));
  const gaps: ViewpointGap[] = [];
  for (const table of [...universe].sort()) {
    const seats = diagrams.filter((viewpoint) => viewpoint.tables.includes(table));
    if (seats.length === 0 && !exempt.has(table)) {
      gaps.push({ table, kind: "unseated", detail: "in no viewpoint besides the overview" });
    }
    if (seats.length > 1 && !VIEWPOINT_SHARED.includes(table)) {
      const ids = seats.map((viewpoint) => viewpoint.id).join(", ");
      gaps.push({ table, kind: "repeated", detail: `seated in ${ids}` });
    }
  }
  for (const table of [...seated].sort()) {
    if (!universe.has(table)) {
      gaps.push({ table, kind: "stale", detail: "seated in a viewpoint, not in the schema" });
    }
  }
  for (const table of [...exempt].sort()) {
    if (seated.has(table)) {
      gaps.push({ table, kind: "exempt_seated", detail: "exempted from a seat, yet seated" });
    }
    if (!universe.has(table)) {
      gaps.push({ table, kind: "exempt_stale", detail: "exempted, but no longer in the schema" });
    }
  }
  return gaps.sort((a, b) => a.table.localeCompare(b.table) || a.kind.localeCompare(b.kind));
}
