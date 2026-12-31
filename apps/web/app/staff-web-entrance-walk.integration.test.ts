import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { addOrgMember, getDb, removeOrgMember } from "@matchwire/db";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { coreRoutes } from "./routes";
import {
  ABSENT,
  type Answer,
  absentRefs,
  answerOf,
  callEntrance,
  closeWorld,
  openWorld,
  type Refs,
  type Staff,
  seedAgreedTermsOnJob,
  seedChatTurnedToJob,
  seedJobInSelection,
  tableDigests,
  withoutRefs,
  world,
} from "./testing/confidential-job-web-world";
import { readRouteTable } from "./testing/route-entrances";
import {
  inputsOf,
  type ReferenceRow,
  type RowInput,
  referenceRows,
  requestOf,
  STAFF_WEB_AGREED_TERMS_INPUTS,
  STAFF_WEB_BLIND_ROWS,
  STAFF_WEB_REFERENCE_INPUTS,
  STAFF_WEB_RULING_ROWS,
  STAFF_WEB_TURNED_CHAT_INPUTS,
} from "./testing/staff-web-entrance-inputs";

/**
 * Staff-side confidentiality over the web's entrances that take a job, or a
 * record hanging off one (ADR-0149), on a real database (ADR-0056). An
 * `assignee_only` job exists only for its assignees. The rows are the
 * `reference` rows of `STAFF_WEB_ENTRANCES`, and of each the same is held:
 *
 * - a staff member who cannot see the job — a member, and an admin while
 *   the assignee remains — is answered exactly as for a reference nothing
 *   holds, and not one row of the database changes;
 * - the job's assignee sends the same request and is answered otherwise, so
 *   no row passes by refusing everyone;
 * - once the assignee has left the organization, an admin is answered as
 *   the assignee was (the escheat), and a plain member still is not.
 *
 * A row the world cannot make tell the two apart is pinned by name in
 * `STAFF_WEB_BLIND_ROWS`, and still asked the first question.
 *
 * Terms agreed in the job's chat stay with the job's readers (ADR-0229): the
 * rows of `STAFF_WEB_AGREED_TERMS_INPUTS` are asked the same three questions
 * again, naming the chat whose topic is the agreed terms and the seat the
 * terms opened.
 *
 * A pair has one chat, and its topic moves (ADR-0142): the rows of
 * `STAFF_WEB_TURNED_CHAT_INPUTS` are asked the three questions a third time,
 * naming a chat that opened on a job everyone sees and whose topic is now the
 * job only its people see. To act on a chat is to read its current topic.
 */

const appRoot = dirname(fileURLToPath(import.meta.url));
const modules = import.meta.glob<Record<string, unknown>>([
  "./routes/*.{ts,tsx}",
  "!./routes/*.test.{ts,tsx}",
]);
const routes = new Map(readRouteTable(coreRoutes).map((item) => [item.id, item]));

const rows = referenceRows();
const called = rows.filter((row) => STAFF_WEB_RULING_ROWS[row.key] === undefined);
const blind = called.filter((row) => STAFF_WEB_BLIND_ROWS[row.key] !== undefined);

/** One request of a row: the row, and what is written for it. */
interface Asked {
  title: string;
  row: ReferenceRow;
  input: RowInput;
}
const told: Asked[] = called
  .filter((row) => STAFF_WEB_BLIND_ROWS[row.key] === undefined)
  .flatMap((row) =>
    inputsOf(row.key).map((input) => ({
      title: input.name === undefined ? row.key : `${row.key} — ${input.name}`,
      row,
      input,
    })),
  );

/** The rows a table asks again, each with the input written for that world. */
const askedAgain = (table: Record<string, RowInput | RowInput[]>): Asked[] =>
  Object.entries(table).flatMap(([key, inputs]) => {
    const row = rows.find((candidate) => candidate.key === key);
    if (row === undefined) throw new Error(`${key} is not a reference row`);
    return [inputs].flat().map((input) => ({
      title: input.name === undefined ? key : `${key} — ${input.name}`,
      row,
      input,
    }));
  });

/** The rows asked again on terms agreed in the job's chat. */
const agreed = askedAgain(STAFF_WEB_AGREED_TERMS_INPUTS);
/** The rows asked again on a chat whose topic moved on to the job. */
const turned = askedAgain(STAFF_WEB_TURNED_CHAT_INPUTS);

/**
 * What the same rule asks that is not one row's request sent as each kind of
 * caller: the test files that hold those claims, and the claims by name. What
 * a page a caller can open answers is the sweep's
 * (`staff-web-page-sweep.integration.test.ts`).
 */
const CLAIMS_HELD_ELSEWHERE: Record<string, string[]> = {
  "staff-record-writes-visibility.integration.test.ts": [
    "treats inaccessible screening decisions as missing even with malformed answers",
    "still confirms and cancels interview times through a job-independent agreement conversation",
  ],
  "staff-record-reads-visibility.integration.test.ts": [
    "still returns a calendar file to unassigned staff for an agreement without a job",
    "includes the conversation link in the calendar file for readers, omits it for seat-only assignees and hides the slot from everyone else",
    "shows an agreement from another restricted conversation with the same person only to assigned staff",
    "ignores organization-wide declines on hidden jobs without hiding the decline notice from another job",
    "shows pending evaluations for restricted jobs only to assignees and administrators on candidate pages",
    "keeps the original job's list, home and recruiting report results unchanged when a conversation switches jobs",
  ],
};

/** A job every staff member sees: its pages are the ones any caller can open. */
let ordinary: Refs;
beforeAll(async () => {
  await openWorld();
  ordinary = await seedJobInSelection({
    ownerPersonId: world.assignee.personId,
    assigneeOnly: false,
  });
});
afterAll(closeWorld);

/**
 * Send one request as `staff`, naming `refs` — from `page`'s path when the
 * path is another record's. The answer has its references and its own
 * instant masked.
 */
async function send(
  { row, input }: Pick<Asked, "row" | "input">,
  staff: Staff,
  refs: Refs,
  page: Refs = refs,
): Promise<Answer> {
  const route = routes.get(row.id);
  if (route?.path === undefined) throw new Error(`${row.id} answers no path`);
  const [field, value = ""] = row.branch === undefined ? [] : row.branch.split("=");
  const call: Parameters<typeof callEntrance>[1] = {
    cookie: staff.cookie,
    ...requestOf(route, row, input, refs, page),
  };
  if (row.side === "action") {
    // `*` is a value no branch compares, in every field a branch is read from.
    const branch =
      field === "*"
        ? { _action: "no-such-verb", intent: "no-such-verb" }
        : { [field ?? ""]: value };
    call.form = { ...branch, ...input.form?.(refs) };
  }
  const module = await modules[`./${route.file}`]?.();
  const entrance = module?.[row.side];
  if (entrance === undefined) throw new Error(`${route.file} exports no ${row.side}`);
  const answer = withoutRefs(await answerOf(await callEntrance(entrance, call)), [
    ...Object.values(refs),
    ...Object.values(page),
    ABSENT,
  ]);
  // The instant an answer was made is not part of what it says.
  return {
    ...answer,
    body: answer.body.replace(/"generatedAt":"[^"]*"/g, '"generatedAt":"<now>"'),
  };
}

/**
 * One job, and who stands where on it. Each of `unseeing` is answered, naming
 * it, as naming nothing, and no table changes; `seeing` is answered otherwise
 * — or, on a row the world cannot tell apart, the same.
 */
async function expectHeld(
  asked: Pick<Asked, "row" | "input">,
  refs: Refs,
  unseeing: readonly Staff[],
  seeing: Staff,
): Promise<void> {
  const blindRow = STAFF_WEB_BLIND_ROWS[asked.row.key];
  const absent = absentRefs(refs);
  // A form that names another record is sent from a page anyone can open, too.
  const pages = asked.input.fromPages === true ? [ordinary, refs] : [undefined];
  const before = await tableDigests();
  for (const caller of unseeing) {
    for (const page of pages) {
      expect(await send(asked, caller, refs, page)).toEqual(
        await send(asked, caller, absent, page),
      );
    }
  }
  const unheld =
    blindRow?.unasked === true ? undefined : await send(asked, seeing, absent, pages.at(-1));
  const still = await tableDigests();
  expect(still).toEqual(before);
  if (unheld === undefined) return;
  const seen = await send(asked, seeing, refs);
  if (blindRow !== undefined) {
    // A row the world can tell apart does not belong in the list.
    expect(seen).toEqual(unheld);
    return;
  }
  expect(seen).not.toEqual(unheld);
  if (asked.input.writes === true) {
    expect(seen.status, seen.body).toBeLessThan(400);
    expect(await tableDigests()).not.toEqual(still);
  }
}

const hiddenJob = (ownerPersonId: string) =>
  seedJobInSelection({ ownerPersonId, assigneeOnly: true });

describe("staff web entry points referencing restricted jobs or their records (ADR-0149)", () => {
  it("covers every reference row in the classification table and lists only its inputs and names", () => {
    const keys = new Set(rows.map((row) => row.key));
    expect(rows.length).toBeGreaterThan(80);
    // Every row is asked, blind or awaiting a ruling, and no list names a row the table lacks.
    const named = [
      STAFF_WEB_REFERENCE_INPUTS,
      STAFF_WEB_BLIND_ROWS,
      STAFF_WEB_RULING_ROWS,
      STAFF_WEB_AGREED_TERMS_INPUTS,
      STAFF_WEB_TURNED_CHAT_INPUTS,
    ];
    expect(named.flatMap((table) => Object.keys(table)).filter((key) => !keys.has(key))).toEqual(
      [],
    );
    const toldKeys = new Set(told.map(({ row }) => row.key));
    for (const [key, { heldBy }] of Object.entries(STAFF_WEB_BLIND_ROWS)) {
      // No input is written for a row the walk cannot tell apart, and its holder is real.
      expect(STAFF_WEB_REFERENCE_INPUTS[key], key).toBeUndefined();
      expect(STAFF_WEB_RULING_ROWS[key], key).toBeUndefined();
      expect(toldKeys.has(heldBy) || existsSync(join(appRoot, heldBy)), `${key} ← ${heldBy}`).toBe(
        true,
      );
    }
    for (const [key, { owner }] of Object.entries(STAFF_WEB_RULING_ROWS)) {
      // A row the walk does not call carries no input.
      expect(STAFF_WEB_REFERENCE_INPUTS[key], key).toBeUndefined();
      expect(owner).toMatch(/^#[1-9]\d*$/);
    }
  });

  it("assigns each assertion outside the walkthrough to a named file", () => {
    for (const [file, claims] of Object.entries(CLAIMS_HELD_ELSEWHERE)) {
      const source = ts.createSourceFile(
        file,
        readFileSync(join(appRoot, file), "utf8"),
        ts.ScriptTarget.Latest,
        true,
      );
      // The file's tests, by the name each `it(…)` is given.
      const names: string[] = [];
      const visit = (node: ts.Node): void => {
        const [name] = ts.isCallExpression(node) ? node.arguments : [];
        if (
          ts.isCallExpression(node) &&
          node.expression.getText(source) === "it" &&
          name !== undefined &&
          ts.isStringLiteralLike(name)
        ) {
          names.push(name.text);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      expect(names, file).toEqual(claims);
    }
  });

  // `%s` spells the whole row; `$title` would be cut short.
  it.each(told.map((asked) => [asked.title, asked] as const))(
    "%s treats invisible references as missing without writes, permits the assignee and permits the administrator after departure",
    async (_title, asked) => {
      const { assignee, colleague, admin } = world;
      const { prepare } = asked.input;
      const hidden = await hiddenJob(assignee.personId);
      await prepare?.(hidden, assignee);
      await expectHeld(asked, hidden, [colleague, admin], assignee);

      const { personId: departingId } = await addOrgMember(
        getDb(),
        { organizationId: world.organizationId },
        { email: `${randomUUID()}@example.com`, name: "Departing Recruiter", role: "member" },
      );
      const left = await hiddenJob(departingId);
      await removeOrgMember(
        getDb(),
        { organizationId: world.organizationId },
        { personId: departingId },
      );
      // The job has come to the admin, who brings the record to the row's state.
      await prepare?.(left, admin);
      await expectHeld(asked, left, [colleague], admin);
    },
  );

  it.each(agreed.map((asked) => [asked.title, asked] as const))(
    "%s hides agreement conversations and seats without writes, permits the job assignee and permits the administrator after departure",
    async (_title, asked) => {
      const { assignee, colleague, admin } = world;
      const { prepare } = asked.input;
      const hidden = await seedAgreedTermsOnJob({ ownerPersonId: assignee.personId });
      await prepare?.(hidden, assignee);
      await expectHeld(asked, hidden, [colleague, admin], assignee);

      const { personId: departingId } = await addOrgMember(
        getDb(),
        { organizationId: world.organizationId },
        { email: `${randomUUID()}@example.com`, name: "Departing Recruiter", role: "member" },
      );
      const left = await seedAgreedTermsOnJob({ ownerPersonId: departingId });
      await removeOrgMember(
        getDb(),
        { organizationId: world.organizationId },
        { personId: departingId },
      );
      await prepare?.(left, admin);
      await expectHeld(asked, left, [colleague], admin);
    },
  );

  it.each(turned.map((asked) => [asked.title, asked] as const))(
    "%s hides conversations moved to the job without writes, permits the assignee and permits the administrator after departure",
    async (_title, asked) => {
      const { assignee, colleague, admin } = world;
      const { prepare } = asked.input;
      const hidden = await seedChatTurnedToJob({ ownerPersonId: assignee.personId });
      await prepare?.(hidden, assignee);
      await expectHeld(asked, hidden, [colleague, admin], assignee);

      const { personId: departingId } = await addOrgMember(
        getDb(),
        { organizationId: world.organizationId },
        { email: `${randomUUID()}@example.com`, name: "Departing Recruiter", role: "member" },
      );
      const left = await seedChatTurnedToJob({ ownerPersonId: departingId });
      await removeOrgMember(
        getDb(),
        { organizationId: world.organizationId },
        { personId: departingId },
      );
      await prepare?.(left, admin);
      await expectHeld(asked, left, [colleague], admin);
    },
  );

  it.each(blind.map((row) => [row.key, row] as const))(
    "%s hides inaccessible references without writes and keeps visible responses identical across setups",
    async (_key, row) => {
      const { assignee, colleague, admin } = world;
      const hidden = await hiddenJob(assignee.personId);
      await expectHeld({ row, input: {} }, hidden, [colleague, admin], assignee);
    },
  );
});
