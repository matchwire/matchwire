import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EMPLOYER_DECISION_KINDS } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { coreRoutes } from "./routes";
import { type FormDispatch, readModuleEntrances } from "./testing/route-dispatch";
import { readRouteTable } from "./testing/route-entrances";
import { DISCRIMINANT_FIELDS } from "./testing/staff-web-dispatch";
import {
  AXIS_FREE_ID_NAMES,
  type EntranceClasses,
  JOB_REFERENCE_NAMES,
  PERSON_NAMES,
  REFERENCE_NAMES_READ_ELSEWHERE,
  STAFF_WEB_ENTRANCES,
  type StaffWebClass,
} from "./testing/staff-web-entrances";
import { STAFF_WEB_ROUTE_SIDES } from "./testing/staff-web-route-sides";

/**
 * The census of the web's staff-side confidentiality axis (ADR-0149),
 * database-free: every staff-side route's loader and every branch of its
 * action sits in exactly one class of `STAFF_WEB_ENTRANCES`, the names an
 * entrance reads decide which classes it may sit in, and the classes that
 * are not a job's are pinned by name.
 *
 * What this file does not see: what an entrance answers — nothing here calls
 * one; a name read by a function another module defines; a reference whose
 * name is not id-shaped and not in `JOB_REFERENCE_NAMES`; and the routes and
 * branch values an EE module adds.
 */

const appRoot = dirname(fileURLToPath(import.meta.url));
const staffItems = readRouteTable(coreRoutes).filter(
  (item) => STAFF_WEB_ROUTE_SIDES[item.id] === "staff",
);
const read = new Map(
  staffItems.map((item) => [
    item.id,
    readModuleEntrances(
      item.file,
      readFileSync(join(appRoot, item.file), "utf8"),
      DISCRIMINANT_FIELDS,
    ),
  ]),
);

const classesOf = (classes: EntranceClasses | undefined): StaffWebClass[] =>
  classes === undefined ? [] : typeof classes === "string" ? [classes] : Object.values(classes);
const rowsOf = (kind: StaffWebClass) =>
  Object.entries(STAFF_WEB_ENTRANCES).flatMap(([id, entrance]) =>
    (["loader", "action"] as const).flatMap((side) => {
      const classes = entrance[side];
      if (classes === undefined) return [];
      if (typeof classes === "string") return classes === kind ? [`${id} ${side}`] : [];
      return Object.entries(classes)
        .filter(([, value]) => value === kind)
        .map(([key]) => `${id} ${side} ${key}`);
    }),
  );
const branchKeys = (dispatch: FormDispatch | undefined) =>
  DISCRIMINANT_FIELDS.flatMap((field) =>
    (dispatch?.compared[field] ?? []).map((value) => `${field}=${value}`),
  );
const isReferenceName = (name: string) => (JOB_REFERENCE_NAMES as readonly string[]).includes(name);

describe("the staff-side entrances and their classification", () => {
  it("every staff-side route is classified, and nothing else is", () => {
    expect(Object.keys(STAFF_WEB_ENTRANCES).sort()).toEqual(
      staffItems.map((item) => item.id).sort(),
    );
    expect(staffItems.length).toBeGreaterThan(50);
  });

  it("a row has a loader and an action exactly when the module exports one", () => {
    const mismatched = staffItems
      .filter((item) => {
        const entrance = STAFF_WEB_ENTRANCES[item.id];
        const exported = read.get(item.id);
        return (
          (entrance?.loader !== undefined) !== (exported?.loader === "function") ||
          (entrance?.action !== undefined) !== (exported?.action === "function")
        );
      })
      .map((item) => item.id);
    expect(mismatched).toEqual([]);
  });

  it("an action that branches has a row per value it compares and one for a value that matches none; an action that does not has one class", () => {
    const keys = (id: string) => {
      const action = STAFF_WEB_ENTRANCES[id]?.action;
      return action === undefined || typeof action === "string" ? [] : Object.keys(action).sort();
    };
    const expected = (id: string) => {
      const compared = branchKeys(read.get(id)?.actionDispatch);
      return compared.length === 0 ? [] : [...compared, "*"].sort();
    };
    const mismatched = staffItems
      .filter((item) => JSON.stringify(keys(item.id)) !== JSON.stringify(expected(item.id)))
      .map((item) => ({ id: item.id, table: keys(item.id), read: expected(item.id) }));
    expect(mismatched).toEqual([]);
    // The walk met branches: the comparison above is not over nothing.
    expect(staffItems.flatMap((item) => expected(item.id)).length).toBeGreaterThan(100);
  });

  it("only the staff decision's detail classes its loader by branch, and by the schema's kinds", () => {
    const branching = Object.entries(STAFF_WEB_ENTRANCES)
      .filter(([, entrance]) => typeof entrance.loader === "object")
      .map(([id]) => id);
    expect(branching).toEqual(["routes/org-decision-detail"]);
    expect(Object.keys(STAFF_WEB_ENTRANCES["routes/org-decision-detail"]?.loader ?? {})).toEqual(
      EMPLOYER_DECISION_KINDS.map((kind) => `kind=${kind}`),
    );
  });
});

describe("what the names an entrance reads allow", () => {
  it("a route whose path carries a job, or a record hanging off one, is a reference, an invitation or the caller's own in every row", () => {
    const misplaced = staffItems
      .filter((item) => item.params.some(isReferenceName))
      .flatMap((item) => {
        const entrance = STAFF_WEB_ENTRANCES[item.id];
        return [...classesOf(entrance?.loader), ...classesOf(entrance?.action)]
          .filter((kind) => !["reference", "explicit_invitation", "own"].includes(kind))
          .map((kind) => `${item.id}: ${kind}`);
      });
    expect(misplaced).toEqual([]);
    expect(staffItems.filter((item) => item.params.some(isReferenceName)).length).toBeGreaterThan(
      15,
    );
  });

  it("an entrance that reads a job-reference name holds a reference or an invitation row, except the named ones", () => {
    const elsewhere = staffItems.flatMap((item) =>
      (["loader", "action"] as const)
        .filter((side) => {
          const dispatch = read.get(item.id)?.[`${side}Dispatch`];
          const classes = classesOf(STAFF_WEB_ENTRANCES[item.id]?.[side]);
          return (
            (dispatch?.fields ?? []).some(isReferenceName) &&
            !classes.some((kind) => kind === "reference" || kind === "explicit_invitation")
          );
        })
        .map((side) => `${item.id} ${side}`),
    );
    expect(elsewhere.sort()).toEqual(Object.keys(REFERENCE_NAMES_READ_ELSEWHERE).sort());
  });

  it.each(
    Object.entries(REFERENCE_NAMES_READ_ELSEWHERE).map(([key, entry]) => ({ key, ...entry })),
  )(
    "$key reads exactly the reference names its entry gives, and holds no row of a job's",
    ({ key, reads }) => {
      const [id = "", side = ""] = key.split(" ");
      const dispatch = read.get(id)?.[side === "loader" ? "loaderDispatch" : "actionDispatch"];
      expect(key in REFERENCE_NAMES_READ_ELSEWHERE && dispatch !== undefined).toBe(true);
      const classes = classesOf(STAFF_WEB_ENTRANCES[id]?.[side === "loader" ? "loader" : "action"]);
      expect(classes.filter((kind) => kind !== "own" && kind !== "no_job_axis")).toEqual([]);
      if (reads.length === 0) {
        // The candidate arm of a module both realms share: the caller's own in every row.
        expect(new Set(classes)).toEqual(new Set(["own"]));
      } else {
        expect((dispatch?.fields ?? []).filter(isReferenceName)).toEqual(reads);
      }
    },
  );

  it("every id-shaped name a staff-side route takes or reads belongs to a named vocabulary", () => {
    const known: readonly string[] = [
      ...JOB_REFERENCE_NAMES,
      ...PERSON_NAMES,
      ...AXIS_FREE_ID_NAMES,
    ];
    const unknown = staffItems.flatMap((item) => {
      const exported = read.get(item.id);
      return [
        ...item.params,
        ...(exported?.loaderDispatch?.fields ?? []),
        ...(exported?.actionDispatch?.fields ?? []),
      ]
        .filter((name) => /(Id|Ids|Token)$|^(id|token|ref|job)$/.test(name))
        .filter((name) => !known.includes(name))
        .map((name) => `${item.id}.${name}`);
    });
    expect(unknown).toEqual([]);
  });
});

describe("the classes that are not walked as a job's", () => {
  it("the invitation rows are pinned by name", () => {
    expect(rowsOf("explicit_invitation").sort()).toEqual([
      "routes/evaluation-request-candidate action *",
      "routes/evaluation-request-candidate action _action=request-resume",
      "routes/evaluation-request-candidate loader",
      "routes/evaluation-request-detail action *",
      "routes/evaluation-request-detail action _action=rewrite-field",
      "routes/evaluation-request-detail action _action=save-evaluation",
      "routes/evaluation-request-detail loader",
      "routes/evaluation-request-material-open loader",
      "routes/evaluation-requests action _action=cancel",
      "routes/evaluation-requests loader",
      "routes/org-decision-detail loader kind=evaluate",
    ]);
  });

  it("the routes that hold a row of the caller's own are pinned by name", () => {
    const routes = [...new Set(rowsOf("own").map((row) => row.split(" ")[0]))];
    expect(routes.sort()).toEqual([
      "routes/api-locale",
      "routes/api-org-availability-busy",
      "routes/api-org-settings-account",
      "routes/api-org-settings-ai",
      "routes/api-org-settings-connections",
      "routes/api-org-settings-data",
      "routes/api-org-settings-notifications",
      "routes/api-org-settings-security",
      "routes/decision-detail",
      "routes/decisions",
      "routes/home",
      "routes/org-calendar",
      "routes/org-legal-notice",
      "routes/org-onboarding",
      "routes/org-ready",
      "routes/org-settings-connections-google-calendar-callback",
      "routes/org-settings-connections-google-calendar-start",
    ]);
  });

  it("every class is populated", () => {
    for (const kind of [
      "reference",
      "set_read",
      "own",
      "no_job_axis",
      "explicit_invitation",
    ] as const) {
      expect(rowsOf(kind).length, kind).toBeGreaterThan(5);
    }
  });
});
