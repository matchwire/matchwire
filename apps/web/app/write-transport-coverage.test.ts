import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { thrownRouteError } from "./components/shell/route-error-test-fixture";
import { isTransportFailed, TRANSPORT_FAILED_STATUS } from "./lib/transport-failure";

// A route can handle a form submission even when its own page contains no form.

type Posture =
  /** The router submits writes here; the module exports `clientAction` and the face reads its answer. */
  | { posture: "guarded" }
  /** The router never submits a write here — the reason says what does. */
  | { posture: "no-router-write"; reason: string }
  /** A write face not yet guarded: the unit that owns it, by key and title. */
  | { posture: "pending"; issue: `#${number}`; title: string }
  /**
   * A read the router carries as a POST. The module exports `clientAction`
   * through `guardPostedRead` and never `guardTransport`; what its failure
   * does to the page is the read ledger's row.
   */
  | { posture: "posted-read"; reason: string };

const guarded: Posture = { posture: "guarded" };
const never = (reason: string): Posture => ({ posture: "no-router-write", reason });

/** Synthetic issue for the planted pending route with an unexpected client action. */
const EMPLOYER_UNIT = {
  issue: "#99",
  title:
    "A failed submission on any of eleven employer forms replaces the whole page with a load error and discards the input",
} as const;
const pendingEmployer: Posture = { posture: "pending", ...EMPLOYER_UNIT };

const GET_ONLY = never("GET-only resource: its action answers 405, nothing submits a write to it");
const RETIRED = never("retired URL: its action is a 301 toward the new home");
const DOCUMENT_POST = never(
  "document POST (native <form> or reloadDocument): the browser navigates, the data router never carries it",
);
const EXTERNAL_CLIENT = never(
  "an external client's HTTP, not a router submission (better-auth / the Sentry SDK)",
);
const READ_POST: Posture = {
  posture: "posted-read",
  reason:
    "a read carried as POST (a fetcher.load-style query with a body): nothing is sent to be saved, so it is no write — its clientAction answers a failed read as the read it is (`guardPostedRead`), and what the page does with that answer is the read ledger's row (`read-transport-coverage.test.ts`)",
};

export const WRITE_POSTURE: Record<string, Posture> = {
  "message-thread.tsx": guarded,
  "conversation.tsx": guarded,

  "job-new.tsx": guarded,
  "job-brief.tsx": guarded,
  "job-tell.tsx": guarded,
  "job-settings.tsx": guarded,
  "company.tsx": guarded,
  "company-tell.tsx": guarded,
  "org-profile.tsx": guarded,
  "org-members.tsx": guarded,
  "org-calendar.tsx": guarded,
  "org-auth.tsx": guarded,

  "job-room.tsx": guarded,
  "report.tsx": guarded,
  "pools.tsx": guarded,
  "pool-detail.tsx": guarded,
  "candidate-detail.tsx": guarded,
  "pipeline-candidacy.tsx": guarded,
  "evaluation-requests.tsx": guarded,
  "evaluation-request-detail.tsx": guarded,
  "evaluation-request-candidate.tsx": guarded,
  "org-ready.tsx": guarded,
  // One module answering /org/decisions (staff) and /decisions (candidate).
  "decisions.tsx": guarded,
  "org-invite.tsx": guarded,
  "org-onboarding.tsx": guarded,
  "org-signin.tsx": guarded,
  "org-signup.tsx": guarded,
  "org-signup-verify.tsx": guarded,
  "org-oauth-consent.tsx": guarded,
  // The legal interstitial's accept: the body is read inside `legalRevisionActionResult`.
  "org-legal-notice.tsx": guarded,
  // The staff settings modal's wires (the tabs' fetchers post here; the components read the answer).
  "api-org-settings-account.tsx": guarded,
  "api-org-settings-security.tsx": guarded,
  "api-org-settings-notifications.tsx": guarded,
  "api-org-settings-connections.tsx": guarded,
  "api-org-settings-ai.tsx": guarded,
  "api-org-settings-data.tsx": guarded,

  "api-settings-account.tsx": guarded,
  "api-settings-ai.tsx": guarded,
  "api-settings-connections.tsx": guarded,
  "api-settings-data.tsx": guarded,
  "api-settings-drafting.tsx": guarded,
  "api-settings-notifications.tsx": guarded,
  "api-settings-security.tsx": guarded,

  "signin.tsx": guarded,
  "reset-password.tsx": guarded,
  "security-setup.tsx": guarded,
  "oauth-consent.tsx": guarded,
  // The legal interstitial's accept: the body is read inside `legalRevisionActionResult`.
  "legal-notice.tsx": guarded,
  "ready.tsx": guarded,

  "calendar.tsx": guarded,
  "privacy.tsx": guarded,
  "search.tsx": guarded,
  "search-job.tsx": guarded,
  "conditions.tsx": guarded,
  "profile.tsx": guarded,
  "engagement-detail.tsx": guarded,
  "decision-detail.tsx": guarded,

  "api-occupations.tsx": guarded,

  // --- GET-only resources (405 on POST) ---
  "api-availability-busy.tsx": GET_ONLY,
  "api-certifications.tsx": GET_ONLY,
  "api-companies.tsx": GET_ONLY,
  "api-favicon.tsx": GET_ONLY,
  "api-job-skills.tsx": GET_ONLY,
  "api-job-switcher.tsx": GET_ONLY,
  "api-occupation-suggestions.tsx": GET_ONLY,
  "api-org-availability-busy.tsx": GET_ONLY,
  "api-organizations.tsx": GET_ONLY,
  "api-skills.tsx": GET_ONLY,
  "interview-slot-ics.tsx": GET_ONLY,
  "message-thread-window.tsx": GET_ONLY,
  "org-calendar-window.tsx": GET_ONLY,
  "org-slot-fit.tsx": GET_ONLY,
  "public-jobs.tsx": GET_ONLY,
  "indexnow-key.tsx": never(
    "GET-only resource: its action answers 405 at the key's own file and 404 anywhere else, nothing submits a write to it",
  ),
  "robots.tsx": GET_ONLY,
  "sitemap-jobs-page.tsx": GET_ONLY,
  "sitemap-jobs.tsx": GET_ONLY,
  "not-found.tsx": never("the catch-all: its action answers 404, nothing submits to it"),

  // --- retired URLs (301 stubs) ---
  "analytics.tsx": RETIRED,
  "applications.tsx": RETIRED,
  "availability-redirect.tsx": RETIRED,
  "candidate-request-evaluation.tsx": RETIRED,
  "connections.tsx": RETIRED,
  "consent.tsx": RETIRED,
  "intent.tsx": RETIRED,
  "job-interest.tsx": RETIRED,
  "org-availability.tsx": RETIRED,
  "org-connections.tsx": RETIRED,
  "org-security.tsx": RETIRED,
  "org-sso.tsx": RETIRED,
  "profile-delete.tsx": RETIRED,
  "profile-import.tsx": RETIRED,
  "profile-security.tsx": RETIRED,
  "settings-availability.tsx": RETIRED,
  "settings-conditions.tsx": RETIRED,
  "settings-connections.tsx": RETIRED,
  "settings-notifications.tsx": RETIRED,
  "settings-privacy.tsx": RETIRED,
  "settings.tsx": RETIRED,

  // --- document POSTs: the browser navigates (sign-out, locale, provider kick-offs) ---
  "signout.tsx": DOCUMENT_POST,
  "org-signout.tsx": DOCUMENT_POST,
  "api-locale.tsx": DOCUMENT_POST,
  "org-settings-connector-start.tsx": DOCUMENT_POST,
  "org-settings-connections-google-calendar-start.tsx": DOCUMENT_POST,
  "settings-connections-google-calendar-start.tsx": DOCUMENT_POST,

  // The members row menu's copy reads the invitation URL with a raw `fetch`
  // (the clipboard needs the value in the gesture's tick), never the router;
  // its own catch says why the copy failed.
  "org-invite-url.tsx": never("a raw fetch from the members row menu, not a router submission"),

  // --- external clients ---
  "api-auth.tsx": EXTERNAL_CLIENT,
  "api-org-auth.tsx": EXTERNAL_CLIENT,
  "api-tunnel.tsx": EXTERNAL_CLIENT,

  // --- reads carried as POST ---
  "api-job-frame-count.tsx": READ_POST,
};

/** The two spellings React Router compels for a route module's server and client write seats. */
const ACTION_EXPORT =
  /^export (?:(?:async )?(?:function|const|let|var) action(?=[\s(<=:])|\{(?:[^}]*?(?:\bas\s+|,\s*)|\s*)action\s*[,}])/m;
const CLIENT_ACTION_EXPORT =
  /^export (?:(?:async )?(?:function|const|let|var) clientAction(?=[\s(<=:])|\{(?:[^}]*?(?:\bas\s+|,\s*)|\s*)clientAction\s*[,}])/m;

/** What a module's source says about its seats — the walk's whole instrument. */
export function writeSeats(source: string): { action: boolean; clientAction: boolean } {
  return { action: ACTION_EXPORT.test(source), clientAction: CLIENT_ACTION_EXPORT.test(source) };
}

/**
 * The verdicts for one module against its ledger entry (or none). Empty =
 * consistent. Pure, so the spelling cases below can run it over planted
 * sources.
 */
export function judge(file: string, source: string, entry: Posture | undefined): string[] {
  const seats = writeSeats(source);
  const problems: string[] = [];
  if (!seats.action) {
    if (entry !== undefined) problems.push(`${file} is in the ledger but exports no action`);
    return problems;
  }
  if (entry === undefined) {
    problems.push(`${file} exports an action but is unclassified — add it to WRITE_POSTURE`);
    return problems;
  }
  if (entry.posture === "guarded" && !seats.clientAction) {
    problems.push(`${file} is guarded but exports no clientAction`);
  }
  if (entry.posture === "posted-read") {
    if (!seats.clientAction || !source.includes("guardPostedRead(serverAction)")) {
      problems.push(
        `${file} is a read carried as a POST but its clientAction does not go through guardPostedRead`,
      );
    }
    if (source.includes("guardTransport(")) {
      problems.push(
        `${file} is a read carried as a POST but goes through guardTransport — a read is not a send`,
      );
    }
    return problems;
  }
  if (entry.posture !== "guarded" && seats.clientAction) {
    problems.push(
      `${file} exports a clientAction but is registered ${entry.posture} — flip it to guarded`,
    );
  }
  return problems;
}

const routesDir = join(dirname(fileURLToPath(import.meta.url)), "routes");

describe("write→transport coverage", () => {
  const onDisk = readdirSync(routesDir)
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f))
    .sort();

  it("every action module on disk is classified, and every ledger key is a module with an action", () => {
    const withAction = onDisk.filter(
      (f) => writeSeats(readFileSync(join(routesDir, f), "utf8")).action,
    );
    expect(withAction).toEqual(Object.keys(WRITE_POSTURE).sort());
  });

  for (const file of onDisk) {
    it(`${file} matches its registered write posture`, () => {
      const source = readFileSync(join(routesDir, file), "utf8");
      expect(judge(file, source, WRITE_POSTURE[file])).toEqual([]);
    });
  }

  it("the ledger is not vacuous: the guarded routes really carry the shared guard", () => {
    for (const [file, posture] of Object.entries(WRITE_POSTURE)) {
      if (posture.posture !== "guarded") continue;
      const source = readFileSync(join(routesDir, file), "utf8");
      expect(source, `${file} must guard with guardTransport`).toContain(
        "guardTransport(serverAction)",
      );
    }
    expect(
      Object.values(WRITE_POSTURE).filter((p) => p.posture === "guarded").length,
    ).toBeGreaterThanOrEqual(2);
  });
});

describe("the classifier's spellings (R6: plant a hit, watch it fire)", () => {
  const actionOnly =
    "export async function action({ request }: Route.ActionArgs) {\n  return null;\n}\n";
  const withClientAction = `${actionOnly}export async function clientAction({ serverAction }: Route.ClientActionArgs) {\n  return guardTransport(serverAction);\n}\n`;

  it("a module with only an action is unclassified without a ledger entry", () => {
    expect(writeSeats(actionOnly)).toEqual({ action: true, clientAction: false });
    expect(judge("planted.tsx", actionOnly, undefined)).toEqual([
      "planted.tsx exports an action but is unclassified — add it to WRITE_POSTURE",
    ]);
  });

  it("a guarded entry needs the clientAction spelling, and a clientAction needs the guarded entry", () => {
    expect(judge("planted.tsx", actionOnly, guarded)).toEqual([
      "planted.tsx is guarded but exports no clientAction",
    ]);
    expect(judge("planted.tsx", withClientAction, guarded)).toEqual([]);
    expect(judge("planted.tsx", withClientAction, pendingEmployer)).toEqual([
      "planted.tsx exports a clientAction but is registered pending — flip it to guarded",
    ]);
    expect(judge("planted.tsx", withClientAction, GET_ONLY)).toHaveLength(1);
  });

  it("the const form and a generic/typed signature are read as the same seats; a mention in prose is not", () => {
    expect(writeSeats("export const action = async () => null;\n")).toMatchObject({ action: true });
    expect(writeSeats("export function clientAction<T>() {}\n")).toMatchObject({
      clientAction: true,
    });
    expect(
      writeSeats("// the route's clientAction keeps it in the face\nexport function loader() {}\n"),
    ).toEqual({
      action: false,
      clientAction: false,
    });
    expect(writeSeats("export async function actionHelper() {}\n")).toMatchObject({
      action: false,
    });
    // A re-export under the compelled name is the same seat.
    expect(writeSeats("export { handler as action };\n")).toMatchObject({ action: true });
    expect(writeSeats('export { action } from "./other";\n')).toMatchObject({ action: true });
    expect(writeSeats("export { loader, action };\n")).toMatchObject({ action: true });
    expect(writeSeats("export let action = async () => null;\n")).toMatchObject({ action: true });
    expect(writeSeats("export { action as serverAction };\n")).toMatchObject({ action: false });
    expect(writeSeats("export { guarded as clientAction, loader };\n")).toMatchObject({
      clientAction: true,
    });
  });

  it("a read carried as a POST needs its clientAction through guardPostedRead, and never the send's guard", () => {
    const postedRead = `${actionOnly}export async function clientAction({ serverAction }: Route.ClientActionArgs) {\n  return guardPostedRead(serverAction);\n}\n`;
    expect(judge("planted.tsx", postedRead, READ_POST)).toEqual([]);
    expect(judge("planted.tsx", actionOnly, READ_POST)).toEqual([
      "planted.tsx is a read carried as a POST but its clientAction does not go through guardPostedRead",
    ]);
    expect(judge("planted.tsx", withClientAction, READ_POST)).toEqual([
      "planted.tsx is a read carried as a POST but its clientAction does not go through guardPostedRead",
      "planted.tsx is a read carried as a POST but goes through guardTransport — a read is not a send",
    ]);
    // The read's guard is not a write's: a write face keeps the send's.
    expect(judge("planted.tsx", postedRead, GET_ONLY)).toHaveLength(1);
  });

  it("every posted-read row's module is on disk with the read's guard, and the posture is in use", () => {
    const rows = Object.entries(WRITE_POSTURE).filter(([, p]) => p.posture === "posted-read");
    expect(rows.map(([file]) => file)).toEqual(["api-job-frame-count.tsx"]);
    for (const [file] of rows) {
      const source = readFileSync(join(routesDir, file), "utf8");
      expect(source, file).toContain("guardPostedRead(serverAction)");
      expect(source, file).not.toContain("guardTransport(");
    }
  });

  it("a ledger key whose module exports no action is a stale entry", () => {
    expect(judge("retired.tsx", "export function loader() {}\n", RETIRED)).toEqual([
      "retired.tsx is in the ledger but exports no action",
    ]);
  });
});

/** Every route module, loaded only when the table asks for it. */
const routeModules = import.meta.glob<{ clientAction?: unknown; shouldRevalidate?: unknown }>(
  "./routes/*.tsx",
);

// The first import of a route module loads most of the app's module graph.
// Load the guarded modules here, while the file is collected and no time
// limit runs: inside a test body the load counts against that body's limit
// and passes it on a busy machine (ADR-0178). Each `load()` below then
// answers from the module cache.
await Promise.all(
  Object.entries(WRITE_POSTURE)
    .filter(([, posture]) => posture.posture === "guarded")
    .map(([file]) => routeModules[`./routes/${file}`]?.()),
);

/** The answer as the router unwraps it: `data()` carries its init, a plain value has none. */
function unwrap(answer: unknown): { data: unknown; status: number | undefined } {
  if (typeof answer === "object" && answer !== null && "init" in answer && "data" in answer) {
    const typed = answer as { data: unknown; init: { status?: number } | null };
    return { data: typed.data, status: typed.init?.status };
  }
  return { data: answer, status: undefined };
}

describe("every guarded route's clientAction keeps a cut-off send in the face", () => {
  const guardedFiles = Object.entries(WRITE_POSTURE)
    .filter(([, posture]) => posture.posture === "guarded")
    .map(([file]) => file)
    .sort();

  it("the table reaches every guarded module", () => {
    for (const file of guardedFiles) expect(routeModules[`./routes/${file}`], file).toBeDefined();
  });

  for (const file of guardedFiles) {
    it(`${file}: a fetch TypeError answers transportFailed on 503, a settled answer passes through`, async () => {
      const load = routeModules[`./routes/${file}`];
      if (load === undefined) throw new Error(`${file} is not a route module`);
      const { clientAction } = await load();
      expect(typeof clientAction, file).toBe("function");
      const run = clientAction as (args: {
        serverAction: () => Promise<unknown>;
      }) => Promise<unknown>;
      const failed = unwrap(
        await run({
          serverAction: async () => {
            throw new TypeError("Failed to fetch");
          },
        }),
      );
      expect(isTransportFailed(failed.data), file).toBe(true);
      expect(failed.status, file).toBe(TRANSPORT_FAILED_STATUS);
      const settled = { ok: true as const };
      expect(await run({ serverAction: async () => settled }), file).toBe(settled);
    });

    it(`${file}: a body refused for its size (a thrown 413) answers tooLarge on 503`, async () => {
      const load = routeModules[`./routes/${file}`];
      if (load === undefined) throw new Error(`${file} is not a route module`);
      const { clientAction } = await load();
      const run = clientAction as (args: {
        serverAction: () => Promise<unknown>;
      }) => Promise<unknown>;
      const refused = await thrownRouteError(null, { status: 413 });
      const answer = unwrap(
        await run({
          serverAction: async () => {
            throw refused;
          },
        }),
      );
      expect(answer.data, file).toEqual({ transportFailed: true, tooLarge: true });
      expect(answer.status, file).toBe(TRANSPORT_FAILED_STATUS);
    });
  }
});

describe("no guarded route re-reads its loaders behind a cut-off send", () => {
  const guardedFiles = Object.entries(WRITE_POSTURE)
    .filter(([, posture]) => posture.posture === "guarded")
    .map(([file]) => file)
    .sort();

  for (const file of guardedFiles) {
    it(`${file}: a submission answered transportFailed on 503 revalidates nothing`, async () => {
      const load = routeModules[`./routes/${file}`];
      if (load === undefined) throw new Error(`${file} is not a route module`);
      const { shouldRevalidate } = await load();
      // No predicate of its own = the router default, which is false behind a 5xx.
      if (typeof shouldRevalidate !== "function") return;
      const url = new URL("http://localhost/page");
      const args = {
        currentUrl: url,
        nextUrl: url,
        currentParams: {},
        nextParams: {},
        formMethod: "POST",
        formAction: url.pathname,
        actionStatus: 503,
        actionResult: { transportFailed: true },
        defaultShouldRevalidate: false,
      };
      expect((shouldRevalidate as (a: typeof args) => boolean)(args), file).toBe(false);
    });
  }
});
