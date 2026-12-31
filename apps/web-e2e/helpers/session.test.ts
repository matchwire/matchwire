import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  E2E_STAFF_PASSWORD,
  seedStaffAccount,
  type SeedDbClient,
  type StaffSignInPage,
  staffSignInWalk,
} from "./session.ts";

const SUCCESS_SEQUENCE = [
  "goto /org/signin",
  "fill org-signin-email staff@example.com",
  "click org-signin-continue",
  "fill org-signin-password *",
  "click org-signin-submit",
  "waitForURL",
] as const;

const STAFF_HOME_URL = "http://localhost:5173/org";

function fakeStaffPage(options: { leftoverSession?: boolean; landings?: boolean[] } = {}) {
  const landings = options.landings ?? [true];
  let leftover = options.leftoverSession === true;
  let currentUrl = "http://localhost:5173/";
  const calls: string[] = [];
  const page: StaffSignInPage = {
    url: () => currentUrl,
    goto: (url: string) => {
      calls.push(`goto ${url}`);
      // A leftover STAFF session bounces /org/signin to the staff home until
      // the signout POST clears it.
      currentUrl = leftover ? STAFF_HOME_URL : `http://localhost:5173${url}`;
      return Promise.resolve(null);
    },
    waitForURL: (url: RegExp, _options?: { timeout?: number }) => {
      calls.push("waitForURL");
      if (landings.shift() === true && url.test(STAFF_HOME_URL)) {
        currentUrl = STAFF_HOME_URL;
        return Promise.resolve();
      }
      return Promise.reject(new Error("page.waitForURL: Timeout 5000ms exceeded."));
    },
    getByTestId: (testId: string) => ({
      fill: (value: string) => {
        // Mask the password so the recorded sequence stays value-stable.
        calls.push(`fill ${testId} ${value === E2E_STAFF_PASSWORD ? "*" : value}`);
        return Promise.resolve();
      },
      click: () => {
        calls.push(`click ${testId}`);
        return Promise.resolve();
      },
    }),
    request: {
      post: (url: string, _options: { form: Record<string, string> }) => {
        calls.push(`post ${url}`);
        leftover = false;
        return Promise.resolve(null);
      },
    },
  };
  return { calls, page };
}

test("staffSignInWalk success path keeps the legacy call sequence (no extra waits)", async () => {
  const { calls, page } = fakeStaffPage();
  await staffSignInWalk(page, "staff@example.com");
  assert.deepEqual(calls, SUCCESS_SEQUENCE);
});

test("staffSignInWalk clears a leftover staff session before filling", async () => {
  const { calls, page } = fakeStaffPage({ leftoverSession: true });
  await staffSignInWalk(page, "staff@example.com");
  assert.deepEqual(calls, [
    "goto /org/signin",
    "post /org/signout",
    "goto /org/signin",
    ...SUCCESS_SEQUENCE.slice(1),
  ]);
});

test("staffSignInWalk reruns the whole walk from a fresh goto when the landing is missed", async () => {
  const { calls, page } = fakeStaffPage({ landings: [false, true] });
  await staffSignInWalk(page, "staff@example.com");
  // Email-first is a two-step form: the retry restarts at /org/signin, so
  // the full sequence repeats — never a bare re-click on a stale document.
  assert.deepEqual(calls, [...SUCCESS_SEQUENCE, ...SUCCESS_SEQUENCE]);
});

const ORGANIZATION_ID = "11111111-1111-4111-8111-111111111111";
const PERSON_ID = "22222222-2222-4222-8222-222222222222";
const STAFF_USER_ID = "33333333-3333-4333-8333-333333333333";

type Recorded = { sql: string; params: unknown[] };

/** `INSERT INTO org_memberships (…)` → `INSERT org_memberships`. */
function labelOf({ sql }: Recorded): string {
  const flat = sql.replace(/\s+/g, " ").trim();
  const verb = flat.startsWith("INSERT") ? "INSERT" : "SELECT";
  const table = /(?:INTO|FROM)\s+(\w+)/.exec(flat)?.[1] ?? "?";
  return `${verb} ${table}`;
}

/**
 * A `pg` client that records every `(sql, params)` and answers the seed's
 * three lookups from the given world — a database-free way to assert what the
 * seed WRITES, the same posture `SUCCESS_SEQUENCE` takes for the walk.
 *
 * An unrecognised statement THROWS rather than answering `[]`: a renamed table
 * or a new lookup would otherwise read as "no rows" and send the seed down a
 * write path these tests would then pin against a fiction.
 */
function fakeDbClient(world: { person?: boolean; staff?: boolean } = {}) {
  const calls: Recorded[] = [];
  const client: SeedDbClient = {
    query: <R>(sql: string, params: unknown[] = []) => {
      calls.push({ sql, params });
      const label = labelOf({ sql, params });
      const rows: unknown[] =
        label === "SELECT organizations"
          ? [{ id: ORGANIZATION_ID }]
          : label === "SELECT persons"
            ? world.person === true
              ? [{ id: PERSON_ID }]
              : []
            : label === "INSERT persons"
              ? [{ id: PERSON_ID }]
              : label === "SELECT staff_auth_users"
                ? world.staff === true
                  ? [{ id: STAFF_USER_ID }]
                  : []
                : label === "INSERT staff_auth_users"
                  ? [{ id: STAFF_USER_ID }]
                  : label === "INSERT staff_auth_accounts" || label === "INSERT org_memberships"
                    ? []
                    : (() => {
                        throw new Error(`the seed issued an unmodelled statement: ${label}`);
                      })();
      return Promise.resolve({ rows: rows as R[] });
    },
  };
  return { calls, client };
}

/** Everything a first-seen email causes, in order. */
const FRESH_SEQUENCE = [
  "SELECT organizations",
  "SELECT persons",
  "INSERT persons",
  "SELECT staff_auth_users",
  "INSERT staff_auth_users",
  "INSERT staff_auth_accounts",
  "INSERT org_memberships",
] as const;

/** A known email: both lookups hit, so only the roster write remains. */
const KNOWN_SEQUENCE = [
  "SELECT organizations",
  "SELECT persons",
  "SELECT staff_auth_users",
  "INSERT org_memberships",
] as const;

test("d1 the seed joins the roster: member, onboarded, conflict-tolerant, by (organization, person)", async () => {
  const { calls, client } = fakeDbClient();
  await seedStaffAccount(client, "staff@example.com", "E2E Staff");
  assert.deepEqual(calls.map(labelOf), [...FRESH_SEQUENCE]);
  const membership = calls.filter((call) => labelOf(call) === "INSERT org_memberships");
  assert.equal(membership.length, 1);
  const sql = (membership[0]?.sql ?? "").replace(/\s+/g, " ").trim();
  assert.match(
    sql,
    /^INSERT INTO org_memberships \(organization_id, person_id, role, onboarded_at\) VALUES \(\$1, \$2, 'member', now\(\)\)/,
  );
  // The role is `member` and nothing else — `admin` breaks org.spec's 403,
  // `evaluator` breaks saveJobPeople's not_full_staff.
  assert.ok(!sql.includes("'admin'"), sql);
  assert.ok(!sql.includes("'evaluator'"), sql);
  // The conflict target is the unique constraint itself; a bare `ON CONFLICT
  // DO NOTHING` would also swallow a future second constraint.
  assert.match(sql, /ON CONFLICT \(organization_id, person_id\) DO NOTHING$/);
  assert.deepEqual(membership[0]?.params, [ORGANIZATION_ID, PERSON_ID]);
});

test("d2 a second seed over existing person and staff rows writes the membership once and nothing else", async () => {
  const first = fakeDbClient({ person: true, staff: true });
  await seedStaffAccount(first.client, "staff@example.com");
  assert.deepEqual(first.calls.map(labelOf), [...KNOWN_SEQUENCE]);

  // The same client again: the recording accumulates, so the SECOND call's
  // slice is what idempotence is asserted on.
  await seedStaffAccount(first.client, "staff@example.com");
  assert.deepEqual(first.calls.map(labelOf).slice(KNOWN_SEQUENCE.length), [...KNOWN_SEQUENCE]);
  assert.equal(first.calls.filter((call) => labelOf(call) === "INSERT org_memberships").length, 2);
  // No person, staff user, or credential row is written on either pass.
  assert.deepEqual(first.calls.filter((call) => labelOf(call).startsWith("INSERT")).map(labelOf), [
    "INSERT org_memberships",
    "INSERT org_memberships",
  ]);
});

test("d3 `{ roster: false }` writes no membership row — and still seeds everything else", async () => {
  const { calls, client } = fakeDbClient();
  await seedStaffAccount(client, "outsider@example.com", "Outsider", { roster: false });
  assert.deepEqual(calls.map(labelOf), FRESH_SEQUENCE.slice(0, -1));
  assert.equal(calls.filter((call) => labelOf(call) === "INSERT org_memberships").length, 0);
  // The opt-out must skip ONLY the roster write: an account that never got
  // seeded would satisfy the assertion above just as happily.
  assert.ok(calls.some((call) => labelOf(call) === "INSERT staff_auth_accounts"));
});
