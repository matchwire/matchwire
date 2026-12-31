import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Check every route so a missing access check cannot also hide the route from this test.

type SurfacePosture =
  /**
   * Full-staff surface: every loader and action reaches `requireFullStaff`;
   * `admin: true` = also has a `requireOrgAdmin` arm; `openLoader` = the
   * loader reads the bare staff session instead (`requireStaffSession`), for
   * the reason given.
   */
  | { gate: "full"; admin?: true; openLoader?: string }
  /** Organization administration: `requireOrgAdmin` only (all-or-nothing, ADR-0091). */
  | { gate: "admin" }
  /** Staff surface DELIBERATELY outside both gates (bare staff session). */
  | { gate: "open"; reason: string }
  /** Not a staff product surface (candidate/neutral realm — see routes.realms.test.ts). */
  | { gate: "none" };

const SURFACE_GATES: Record<string, SurfacePosture> = {
  // --- Full-staff surfaces (requireFullStaff; evaluator subtracted) ---
  "api-job-switcher.tsx": { gate: "full" },
  "api-occupation-suggestions.tsx": { gate: "full" },
  "candidates-count.tsx": { gate: "full" },
  "candidate-material-open.tsx": { gate: "full" },
  // The picker's material resource: the proposable jobs for one candidate, staff-gated.
  "candidate-proposal-options.tsx": { gate: "full" },
  "candidate-detail.tsx": { gate: "full" },
  // Rename intent stays admin-gated inside the action (ADR-0091 all-or-nothing).
  "company.tsx": { gate: "full", admin: true },
  "company-tell.tsx": { gate: "full" },
  // Forked: the staff decision arm (the decision queue) — one
  // module answering `/org/decisions` and `/decisions` by path. Deciding
  // re-gates on full staff.
  "decisions.tsx": {
    gate: "full",
    openLoader:
      "an evaluator's requests are their decisions, so the queue reads the bare staff session and answers a session without a roster row 403 itself (ADR-0185)",
  },
  // Forked: the staff ICS arm.
  "interview-slot-ics.tsx": { gate: "full" },
  "job-brief.tsx": { gate: "full" },
  // The staff-only public listing preview of the internet listing.
  "job-public-preview.tsx": { gate: "full" },
  "job-pipeline.tsx": { gate: "full" },
  "job-settings.tsx": { gate: "full" },
  "job-jsonld.tsx": { gate: "full" },
  "job-new.tsx": { gate: "full" },
  "job-reference.tsx": { gate: "full" },
  "job-room.tsx": { gate: "full" },
  "job-tell.tsx": { gate: "full" },
  "jobs.tsx": { gate: "full" },
  "message-thread.tsx": { gate: "full" },
  // The reply card's chat window read: the thread page's own gate, nothing rendered.
  "message-thread-window.tsx": { gate: "full" },
  "messages.tsx": { gate: "full" },
  "org-availability.tsx": { gate: "none" },
  "org-calendar.tsx": { gate: "full" },
  // The decision panel's 3-day calendar read: the same person-scoped supply.
  "org-calendar-window.tsx": { gate: "full" },
  "org-slot-fit.tsx": { gate: "full" },
  "org-settings-connections-google-calendar-start.tsx": { gate: "full" },
  "org-settings-connections-google-calendar-callback.tsx": { gate: "full" },
  "api-org-availability-busy.tsx": { gate: "full" },
  // Redirect-only OAuth callback (ADR-0148): a full-staff session is a hard
  // requirement on top of the state cookie's nonce — full staff, not admin,
  // matching the settings tab's operation gate.
  "org-connections-callback.tsx": { gate: "full" },
  // The staff connections-tab wire: the connector write re-gates on full staff.
  "api-org-settings-connections.tsx": {
    gate: "full",
    openLoader: "an evaluator's settings-modal prefetch must get an empty payload, not a 403",
  },
  // The staff connector kick-off: document-POST 303 to the
  // provider — a full-staff act (sources are org assets, ADR-0148 revision).
  "org-settings-connector-start.tsx": { gate: "full" },
  "pipeline-candidacy.tsx": { gate: "full" },
  "pool-detail.tsx": { gate: "full" },
  "pools.tsx": { gate: "full" },
  "report.tsx": { gate: "full" },

  // --- Organization administration (requireOrgAdmin, all-or-nothing) ---
  "org-profile.tsx": { gate: "admin" },
  "org-members.tsx": { gate: "admin" },
  // The authentication tab (2FA policy + tenant-IdP SSO) that absorbed /org/sso.
  "org-auth.tsx": { gate: "admin" },

  // --- Deliberately gate-less staff surfaces (registered `open`) ---
  "decision-detail.tsx": {
    gate: "open",
    reason:
      "Both routes check the session. The staff route returns not found for users outside the roster (ADR-0185) and requires permission to decide.",
  },
  "org-home.tsx": {
    gate: "open",
    reason:
      "Evaluators also land on /org. loadStaffHome hides the board from them. The loader returns 403 for users outside the roster (ADR-0185).",
  },
  "evaluation-requests.tsx": {
    gate: "open",
    reason: "the evaluator seat's home surface — the full-staff gate would lock evaluators out",
  },
  "evaluation-request-detail.tsx": {
    gate: "open",
    reason: "evaluator-facing detail — same as evaluation-requests",
  },
  "evaluation-request-candidate.tsx": {
    gate: "open",
    reason:
      "the evaluation page's blind SlideOver wire — evaluator-facing like the detail; the request's own visibility is the gate",
  },
  "evaluation-request-material-open.tsx": {
    gate: "open",
    reason:
      "where a résumé row of the evaluation page's panel opens — evaluator-facing like the panel's wire; its entrance is the same read as the wire's (the request's own visibility and its items)",
  },
  "job-interest.tsx": { gate: "open", reason: "redirect only; the destination owns the gate" },
  "org-oauth-consent.tsx": {
    gate: "open",
    reason: "own-connection consent — every staff role authorizes its own MCP client (ADR-0175)",
  },
  "org-onboarding.tsx": {
    gate: "open",
    reason: "shell-less account-state onboarding; both roles must pass",
  },
  "org-legal-notice.tsx": {
    gate: "open",
    reason: "Every staff member must confirm revised legal documents.",
  },
  "org-ready.tsx": {
    gate: "open",
    reason: "Evaluators also finish account setup here after signing in.",
  },
  "api-org-settings-security.tsx": {
    gate: "open",
    reason: "All staff members manage their own credentials in the security tab.",
  },
  "api-org-settings-account.tsx": {
    gate: "open",
    reason:
      "All staff members can change their own sign-in identity, avatar and time zone in the account tab.",
  },
  "api-org-settings-data.tsx": {
    gate: "open",
    reason:
      "Staff can give up their own seat in the data tab. The removal operation protects the last administrator.",
  },
  "api-org-settings-notifications.tsx": {
    gate: "open",
    reason:
      "All staff, including evaluators, manage their own notifications. The server filters rows by role.",
  },
  "api-org-settings-ai.tsx": {
    gate: "open",
    reason: "All staff members can revoke their own AI connections in settings (ADR-0175 R4).",
  },

  // --- Candidate / neutral realms (no org gate; routes.realms.test.ts owns the realm axis) ---
  "analytics.tsx": { gate: "none" },
  "api-auth.tsx": { gate: "none" },
  "api-certifications.tsx": { gate: "none" },
  "api-companies.tsx": { gate: "none" },
  "api-favicon.tsx": { gate: "none" },
  "api-health.tsx": { gate: "none" },
  "api-job-frame-count.tsx": { gate: "none" },
  "api-locale.tsx": { gate: "none" },
  "api-i18n.tsx": { gate: "none" },
  "public-jobs.tsx": { gate: "none" },
  "public-job.tsx": { gate: "none" },
  // The jobs sitemap's index and pages: anonymous XML resources over the one public judgement.
  "robots.tsx": { gate: "none" },
  "sitemap-jobs.tsx": { gate: "none" },
  "sitemap-jobs-page.tsx": { gate: "none" },
  // The host's IndexNow key file, named after the key: an environment value, no organization.
  "indexnow-key.tsx": { gate: "none" },
  "api-occupations.tsx": { gate: "none" },
  "api-organizations.tsx": { gate: "none" },
  "api-org-auth.tsx": { gate: "none" },
  "api-settings-account.tsx": { gate: "none" },
  "api-settings-connections.tsx": { gate: "none" },
  "api-settings-ai.tsx": { gate: "none" },
  "api-settings-drafting.tsx": { gate: "none" },
  "api-availability-busy.tsx": { gate: "none" },
  "settings-connections-google-calendar-start.tsx": { gate: "none" },
  "settings-connections-google-calendar-callback.tsx": { gate: "none" },
  "api-settings-data.tsx": { gate: "none" },
  "api-settings-notifications.tsx": { gate: "none" },
  "api-settings-security.tsx": { gate: "none" },
  // 301 stub into the settings modal; the staff-shell gate owns the round-trip.
  "org-security.tsx": { gate: "none" },
  // 301 stub: connections into the settings modal; the
  // staff-shell gate owns the signed-out round-trip.
  "org-connections.tsx": { gate: "none" },
  // 301 stub into /org/auth (the tab that absorbed the SSO page); the
  // staff-shell gate owns the signed-out round-trip.
  "org-sso.tsx": { gate: "none" },
  "api-skills.tsx": { gate: "none" },
  "api-job-skills.tsx": { gate: "none" },
  "api-tunnel.tsx": { gate: "none" },
  "application-detail.tsx": { gate: "none" },
  "applications.tsx": { gate: "none" },
  "availability-redirect.tsx": { gate: "none" },
  "calendar.tsx": { gate: "none" },
  "candidate-request-evaluation.tsx": { gate: "none" },
  "conditions.tsx": { gate: "none" },
  "connections.tsx": { gate: "none" },
  "consent.tsx": { gate: "none" },
  "engagement-detail.tsx": { gate: "none" },
  "home.tsx": { gate: "none" },
  "intent.tsx": { gate: "none" },
  "not-found.tsx": { gate: "none" },
  "privacy-history.tsx": { gate: "none" },
  "privacy.tsx": { gate: "none" },
  "oauth-authorize.tsx": { gate: "none" },
  "oauth-consent.tsx": { gate: "none" },
  "org-oauth-authorize.tsx": { gate: "none" },
  "org-invite.tsx": { gate: "none" },
  "org-invite-url.tsx": { gate: "admin" },
  "org-signin.tsx": { gate: "none" },
  "org-signout.tsx": { gate: "none" },
  "org-signup.tsx": { gate: "none" },
  "org-signup-verify.tsx": { gate: "none" },
  "legal-notice.tsx": { gate: "none" },
  "profile.tsx": { gate: "none" },
  "profile-delete.tsx": { gate: "none" },
  "profile-export.tsx": { gate: "none" },
  "profile-export-archive.tsx": { gate: "none" },
  "profile-material-file.tsx": { gate: "none" },
  "profile-import.tsx": { gate: "none" },
  "profile-security.tsx": { gate: "none" },
  "ready.tsx": { gate: "none" },
  "reports.tsx": { gate: "none" },
  "reset-password.tsx": { gate: "none" },
  "conversation.tsx": { gate: "none" },
  "search.tsx": { gate: "none" },
  "search-job.tsx": { gate: "none" },
  "security-setup.tsx": { gate: "none" }, // Candidate onboarding SMS-2FA sheet.
  "settings.tsx": { gate: "none" },
  "settings-availability.tsx": { gate: "none" },
  "settings-conditions.tsx": { gate: "none" },
  "settings-connections.tsx": { gate: "none" },
  "settings-notifications.tsx": { gate: "none" },
  "settings-privacy.tsx": { gate: "none" },
  "signin.tsx": { gate: "none" },
  "signout.tsx": { gate: "none" },
  "welcome.tsx": { gate: "none" },
  "site-webmanifest.tsx": { gate: "none" },
  "styleguide.tsx": { gate: "none" },
  "well-known-oauth-authorization-server.tsx": { gate: "none" },
  "well-known-oauth-authorization-server-org.tsx": { gate: "none" },
};

const routesDir = join(dirname(fileURLToPath(import.meta.url)), "routes");
const routesConfig = readFileSync(join(dirname(routesDir), "routes.ts"), "utf8");

function registeredRouteFiles(): string[] {
  return [...routesConfig.matchAll(/routes\/([a-z0-9-]+\.tsx)/g)].map(
    (match) => match[1] as string,
  );
}

type FunctionNode = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression;

function isFunctionNode(node: ts.Node | undefined): node is FunctionNode {
  return (
    node !== undefined &&
    (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node))
  );
}

function isExported(statement: ts.Statement): boolean {
  return (
    ts.canHaveModifiers(statement) &&
    ts.getModifiers(statement)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) === true
  );
}

/** The module's top-level functions by name: declarations, and consts holding a function. */
function moduleFunctions(sourceFile: ts.SourceFile): Map<string, FunctionNode> {
  const functions = new Map<string, FunctionNode>();
  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      functions.set(statement.name.text, statement);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name) && isFunctionNode(declaration.initializer)) {
          functions.set(declaration.name.text, declaration.initializer);
        }
      }
    }
  }
  return functions;
}

/**
 * Every name called as `name(…)` from `root`, following each call into the
 * module's own function of that name. A name only mentioned (a type query,
 * a value passed along) is not a call.
 */
function namesCalled(root: ts.Node, functions: Map<string, FunctionNode>): Set<string> {
  const called = new Set<string>();
  const entered = new Set<ts.Node>([root]);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      called.add(node.expression.text);
      const local = functions.get(node.expression.text);
      if (local !== undefined && !entered.has(local)) {
        entered.add(local);
        visit(local);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return called;
}

/** The names a destructuring pattern binds, at any depth. */
function boundNames(pattern: ts.BindingName): string[] {
  if (ts.isIdentifier(pattern)) return [pattern.text];
  return pattern.elements.flatMap((element) =>
    ts.isOmittedExpression(element) ? [] : boundNames(element.name),
  );
}

type Entrance = {
  name: "loader" | "action";
  /** False only for a function that declares no parameter: it holds no request to judge. */
  takesArguments: boolean;
  called: ReadonlySet<string>;
};

/**
 * The server entrances a route module exports — `export function`,
 * `export const … =` and `export { local as … }` alike. `clientLoader` and
 * `clientAction` run in the browser and reach the server only through these
 * two, so they are not entrances. An entrance whose body this module does
 * not show as a function — re-exported from another module, possibly
 * through `export * from`, bound by destructuring, or declared any other
 * way — reaches nothing.
 */
export function serverEntrances(file: string, source: string): Entrance[] {
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const functions = moduleFunctions(sourceFile);
  const bodies = new Map<Entrance["name"], ts.Node | undefined>();
  const isEntrance = (name: string): name is Entrance["name"] =>
    name === "loader" || name === "action";
  let exportsAnotherModule = false;
  for (const statement of sourceFile.statements) {
    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause === undefined && !statement.isTypeOnly)
        exportsAnotherModule = true;
      // A type-only export is erased, so it neither is an entrance nor shadows a star export.
      if (
        statement.isTypeOnly ||
        statement.exportClause === undefined ||
        !ts.isNamedExports(statement.exportClause)
      ) {
        continue;
      }
      for (const element of statement.exportClause.elements) {
        if (element.isTypeOnly || !isEntrance(element.name.text)) continue;
        const local = (element.propertyName ?? element.name).text;
        bodies.set(
          element.name.text,
          statement.moduleSpecifier === undefined ? functions.get(local) : undefined,
        );
      }
      continue;
    }
    if (!isExported(statement)) continue;
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      if (isEntrance(statement.name.text)) bodies.set(statement.name.text, statement);
    } else if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) {
          if (isEntrance(declaration.name.text)) {
            bodies.set(declaration.name.text, declaration.initializer ?? declaration);
          }
        } else {
          for (const name of boundNames(declaration.name)) {
            if (isEntrance(name)) bodies.set(name, undefined);
          }
        }
      }
    } else {
      // Any other exported declaration (`export import action = …`, a class, a namespace) shows no function body.
      const name = (statement as { name?: ts.Node }).name;
      if (name !== undefined && ts.isIdentifier(name) && isEntrance(name.text)) {
        bodies.set(name.text, undefined);
      }
    }
  }
  // A module's own export shadows a star export, so only a name it does not declare can come through.
  if (exportsAnotherModule) {
    for (const name of ["loader", "action"] as const) {
      if (!bodies.has(name)) bodies.set(name, undefined);
    }
  }
  return [...bodies].map(([name, body]) => ({
    name,
    takesArguments: !(isFunctionNode(body) && body.parameters.length === 0),
    called: body === undefined ? new Set<string>() : namesCalled(body, functions),
  }));
}

const POSTURE_GATE = { full: "requireFullStaff", admin: "requireOrgAdmin" } as const;

/**
 * The verdicts for one route module's entrances against its posture. Empty =
 * consistent. Pure, so the planted cases below can run it.
 */
export function judgeEntrances(file: string, source: string, posture: SurfacePosture): string[] {
  if (posture.gate !== "full" && posture.gate !== "admin") return [];
  const gate = POSTURE_GATE[posture.gate];
  const openLoader = posture.gate === "full" && posture.openLoader !== undefined;
  const judged = serverEntrances(file, source).filter((entrance) => entrance.takesArguments);
  const problems: string[] = [];
  if (judged.length === 0) {
    problems.push(
      `${file} is "${posture.gate}" but no loader or action takes a request — register it open or none`,
    );
  }
  for (const entrance of judged) {
    if (openLoader && entrance.name === "loader") {
      if (!entrance.called.has("requireStaffSession")) {
        problems.push(`${file} loader is registered openLoader and must reach requireStaffSession`);
      }
      if (entrance.called.has("requireFullStaff")) {
        problems.push(`${file} loader reaches requireFullStaff — its openLoader no longer holds`);
      }
    } else if (!entrance.called.has(gate)) {
      problems.push(`${file} ${entrance.name} must reach ${gate}`);
    }
  }
  if (openLoader && !judged.some((entrance) => entrance.name === "loader")) {
    problems.push(`${file} is registered openLoader but no loader takes a request`);
  }
  return problems;
}

describe("surface→gate coverage", () => {
  it("every registered route is classified — a new surface cannot merge unregistered", () => {
    expect([...new Set(registeredRouteFiles())].sort()).toEqual(Object.keys(SURFACE_GATES).sort());
  });

  it("every module on disk is registered — the sweep cannot fail open", () => {
    const onDisk = readdirSync(routesDir).filter((f) => /\.tsx?$/.test(f) && !/\.test\./.test(f));
    expect(onDisk.sort()).toEqual(Object.keys(SURFACE_GATES).sort());
  });

  it("the gate really exists and the retired keyed gate stays retired (the sweep is not vacuous)", () => {
    const orgServer = readFileSync(join(dirname(routesDir), "org.server.ts"), "utf8");
    expect(orgServer).toContain("export async function requireFullStaff");
    expect(orgServer).not.toContain("requireOrgPermission");
    const full = Object.values(SURFACE_GATES).filter((p) => p.gate === "full");
    expect(full.length).toBeGreaterThanOrEqual(20);
  });

  for (const [file, posture] of Object.entries(SURFACE_GATES)) {
    it(`${file} matches its registered posture (${posture.gate})`, () => {
      const source = readFileSync(join(routesDir, file), "utf8");
      const callsFullStaff = /requireFullStaff\(/.test(source);
      const callsAdmin = /requireOrgAdmin\(/.test(source);
      expect(/requireOrgPermission/.test(source), `${file} references the retired keyed gate`).toBe(
        false,
      );
      expect(judgeEntrances(file, source, posture)).toEqual([]);
      if (posture.gate === "full") {
        expect(callsAdmin, `${file} requireOrgAdmin arm must match the registry`).toBe(
          posture.admin === true,
        );
      } else {
        expect(
          callsFullStaff,
          `${file} is "${posture.gate}" — it must not call requireFullStaff`,
        ).toBe(false);
        if (posture.gate === "open") {
          expect(callsAdmin, `${file} is open — no admin gate`).toBe(false);
          expect(
            /requireStaffSession\(/.test(source),
            `${file} is a registered-open STAFF surface — it must still hold the staff session`,
          ).toBe(true);
        } else if (posture.gate === "none") {
          expect(callsAdmin, `${file} carries no org gate`).toBe(false);
        }
      }
    });
  }
});

describe("the entrance reader's branches (plant a hit, watch it fire)", () => {
  const FULL: SurfacePosture = { gate: "full" };
  const gated = (body: string) => `import { requireFullStaff } from "../org.server";\n${body}\n`;

  it("reads the three spellings of an export, and only the one that reaches the gate passes", () => {
    const declaration = "export async function action({ request, context }) { %s }";
    const constant = "export const action = async ({ request, context }) => { %s };";
    const named =
      "async function handler({ request, context }) { %s }\nexport { handler as action };";
    for (const spelling of [declaration, constant, named]) {
      expect(serverEntrances("planted.tsx", spelling.replace("%s", "")).map((e) => e.name)).toEqual(
        ["action"],
      );
      expect(judgeEntrances("planted.tsx", gated(spelling.replace("%s", "")), FULL)).toEqual([
        "planted.tsx action must reach requireFullStaff",
      ]);
      expect(
        judgeEntrances(
          "planted.tsx",
          gated(spelling.replace("%s", "await requireFullStaff(request, context);")),
          FULL,
        ),
      ).toEqual([]);
    }
  });

  it("judges the loader and the action apart — a gated loader does not cover the action", () => {
    const source = gated(
      [
        "export async function loader({ request, context }) { await requireFullStaff(request, context); }",
        "export async function action({ request }) { await requireStaffSession(request); }",
      ].join("\n"),
    );
    expect(judgeEntrances("planted.tsx", source, FULL)).toEqual([
      "planted.tsx action must reach requireFullStaff",
    ]);
    expect(judgeEntrances("planted.tsx", source, { gate: "admin" })).toEqual([
      "planted.tsx loader must reach requireOrgAdmin",
      "planted.tsx action must reach requireOrgAdmin",
    ]);
  });

  it("does not count clientLoader or clientAction as entrances", () => {
    const clientOnly = gated(
      "export async function clientAction({ request }) { await requireFullStaff(request); }",
    );
    expect(serverEntrances("planted.tsx", clientOnly)).toEqual([]);
    expect(judgeEntrances("planted.tsx", clientOnly, FULL)).toEqual([
      'planted.tsx is "full" but no loader or action takes a request — register it open or none',
    ]);
    const withUngatedClient = gated(
      [
        "export async function loader({ request, context }) { await requireFullStaff(request, context); }",
        "export async function clientLoader({ serverLoader }) { return serverLoader(); }",
      ].join("\n"),
    );
    expect(judgeEntrances("planted.tsx", withUngatedClient, FULL)).toEqual([]);
  });

  it("does not ask a gate of an entrance that takes no argument", () => {
    const methodOnly =
      "export async function action() { throw new Response(null, { status: 405 }); }";
    expect(
      judgeEntrances(
        "planted.tsx",
        gated(
          `export async function loader({ request, context }) { await requireFullStaff(request, context); }\n${methodOnly}`,
        ),
        FULL,
      ),
    ).toEqual([]);
    expect(judgeEntrances("planted.tsx", methodOnly, FULL)).toEqual([
      'planted.tsx is "full" but no loader or action takes a request — register it open or none',
    ]);
    expect(judgeEntrances("planted.tsx", "export const meta = () => [];", FULL)).toHaveLength(1);
  });

  it("follows calls into the module's own functions, and no further", () => {
    const throughDeclaration = gated(
      [
        "async function staffAction(request, context) { return await requireFullStaff(request, context); }",
        "export async function action({ request, context }) { return await staffAction(request, context); }",
      ].join("\n"),
    );
    expect(judgeEntrances("planted.tsx", throughDeclaration, FULL)).toEqual([]);
    const throughConstant = gated(
      [
        "const gate = async (request) => requireFullStaff(request);",
        "async function staffAction(request) { return withBody(request, () => gate(request)); }",
        "export async function action({ request }) { return staffAction(request); }",
      ].join("\n"),
    );
    expect(judgeEntrances("planted.tsx", throughConstant, FULL)).toEqual([]);
    // A name only mentioned is not a call, and another module's helper is not followed.
    const mentionedOnly = gated(
      [
        "type Session = Awaited<ReturnType<typeof requireFullStaff>>;",
        "import { staffAction } from './staff-action';",
        "export async function action({ request }) { return staffAction(request, requireFullStaff); }",
      ].join("\n"),
    );
    expect(judgeEntrances("planted.tsx", mentionedOnly, FULL)).toEqual([
      "planted.tsx action must reach requireFullStaff",
    ]);
    expect(judgeEntrances("planted.tsx", "export { action } from './elsewhere';", FULL)).toEqual([
      "planted.tsx action must reach requireFullStaff",
    ]);
    // Nor is a body this module does not show: a star export, a destructured binding, an import alias.
    const gatedLoader =
      "export async function loader({ request, context }) { await requireFullStaff(request, context); }";
    expect(
      judgeEntrances("planted.tsx", gated(`${gatedLoader}\nexport * from './elsewhere';`), FULL),
    ).toEqual(["planted.tsx action must reach requireFullStaff"]);
    expect(
      judgeEntrances(
        "planted.tsx",
        gated(`${gatedLoader}\nexport const { action } = handlers;`),
        FULL,
      ),
    ).toEqual(["planted.tsx action must reach requireFullStaff"]);
    expect(
      judgeEntrances(
        "planted.tsx",
        gated(`${gatedLoader}\nexport import action = handlers.action;`),
        FULL,
      ),
    ).toEqual(["planted.tsx action must reach requireFullStaff"]);
    // A type-only export is erased: the star export's action is the one that runs.
    const gate =
      "async function gate({ request, context }) { await requireFullStaff(request, context); }";
    for (const typeOnly of ["export type { gate as action };", "export { type gate as action };"]) {
      expect(
        judgeEntrances(
          "planted.tsx",
          gated(`${gatedLoader}\n${gate}\n${typeOnly}\nexport * from './elsewhere';`),
          FULL,
        ),
      ).toEqual(["planted.tsx action must reach requireFullStaff"]);
    }
  });

  it("holds an openLoader row's loader to the bare staff session it names", () => {
    const OPEN_LOADER: SurfacePosture = { gate: "full", openLoader: "planted" };
    const action =
      "export async function action({ request, context }) { await requireFullStaff(request, context); }";
    const bare = `export async function loader({ request }) { await requireStaffSession(request); }\n${action}`;
    expect(judgeEntrances("planted.tsx", bare, OPEN_LOADER)).toEqual([]);
    expect(judgeEntrances("planted.tsx", bare, FULL)).toEqual([
      "planted.tsx loader must reach requireFullStaff",
    ]);
    const full = `export async function loader({ request, context }) { await requireFullStaff(request, context); }\n${action}`;
    expect(judgeEntrances("planted.tsx", full, OPEN_LOADER)).toEqual([
      "planted.tsx loader is registered openLoader and must reach requireStaffSession",
      "planted.tsx loader reaches requireFullStaff — its openLoader no longer holds",
    ]);
    expect(judgeEntrances("planted.tsx", action, OPEN_LOADER)).toEqual([
      "planted.tsx is registered openLoader but no loader takes a request",
    ]);
  });
});
