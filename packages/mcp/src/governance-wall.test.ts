import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { CANDIDATE_INSTRUCTIONS, CANDIDATE_SCREEN_ONLY_MOVES } from "./instructions";
import { productTools } from "./tools";

// The same DB-free module mocks as tool-surface.test.ts: the registry
// references these at module-evaluation time, and the sweep must run in the
// unit lane without any configured database.
vi.mock("@matchwire/rag", () => ({
  search: vi.fn(),
  matchJobsForPerson: vi.fn(),
  matchPersonsForJob: vi.fn(),
  matchDegradation: vi.fn(),
  searchJobsForViewer: vi.fn(),
  QueryEmbeddingUnavailableError: class extends Error {},
}));
vi.mock("@matchwire/db", () => ({
  getDb: vi.fn(() => ({}) as never),
  SAVED_SEARCH_LIMIT: 50,
  JOB_POSTING_KEYED_FETCH_MAX_IDS: 500,
}));

/**
 * The decision-verb name classes that must NEVER appear as a tool name
 * (each row: the class it walls off). Patterns run over NAMES only —
 * descriptions may honestly explain that a human decides.
 */
const FORBIDDEN_NAME_PATTERNS: readonly { pattern: RegExp; wall: string }[] = [
  { pattern: /decide/i, wall: "deciding on behalf of another person" },
  { pattern: /approve/i, wall: "authorizing another person's actions" },
  // Granting access to a material is a separate act that a person can perform.
  { pattern: /delegat/i, wall: "delegation grant/revoke (ADR-0109, human-UI-only)" },
  { pattern: /decision/i, wall: "the decision queue read (equivalent to list_employer_decisions)" },
  {
    pattern: /exclusion/i,
    wall: "the former intent exclusion list, now part of the company block list",
  },
  {
    pattern: /intent_visibility/i,
    wall: "the former intent visibility setting, now part of the company block list",
  },
  // Candidate-side human-only ceremonies. NOT /secret/i — it would
  // collide with the legitimate rotate_person_webhook_endpoint_secret — and no broad
  // /auth/i or /session/i nets: the ledger stays 1:1 with ceremony verbs. The
  // credential revocation spellings are caught by /credential/i, /passkey/i
  // and /oauth/i below, never by a bare revocation stem.
  { pattern: /password/i, wall: "password management in account settings" },
  { pattern: /passkey/i, wall: "passkey deletion in account settings" },
  { pattern: /2fa/i, wall: "enabling, activating or disabling two-factor authentication" },
  { pattern: /credential/i, wall: "other account credential management" },
  { pattern: /oauth/i, wall: "OAuth connections and authorization" },
  { pattern: /consent/i, wall: "accepting or denying access at /oauth/consent (ADR-0093)" },
  { pattern: /onboard/i, wall: "completing setup at /ready (markPersonOnboarded)" },
  // Article 5 requires people to perform important actions on screen. Accepting the operator's
  // legal documents is a sign-up ceremony with no tool name.
  { pattern: /legal/i, wall: "accepting legal documents (recordLegalAcceptance)" },
  {
    pattern: /terms/i,
    wall: "accepting legal documents through accept_terms",
  },
];

/**
 * Human-UI-only `@matchwire/db` verbs whose IMPORT the source sweep pins to
 * zero — a tool could dodge the name patterns, but not the import wall.
 */
const WALLED_DB_VERBS = [
  // The decision-queue read (ADR-0108).
  { symbol: "listEmployerDecisionsPage", module: "decision-queue.ts" },
  { symbol: "resolveIntentViewerScope", module: "intent-visibility.ts" },
  // Removing an exclusion widens disclosure and requires the person.
  { symbol: "revokeCandidateRefusal", module: "candidate-refusals.ts" },
  // The /ready bootstrap completion: onboarding an agent's own
  // person is a human ceremony, never an MCP write.
  { symbol: "markPersonOnboarded", module: "candidate-profile.ts" },
  // Legal-document acceptance: the sign-up consent checkbox is a
  // human-UI-only ceremony — no tool composes the writer.
  { symbol: "recordLegalAcceptance", module: "legal-acceptance.ts" },
  // Account deletion: with the terms acceptance above, one of
  // the canon's two person-only acts (docs/product-canon.md §5) — no tool
  // composes the choke or the candidate door. The inner sweep `deletePerson`
  // is NOT a row: this sweep does not exclude tests, and the integration
  // suites here use it for fixture teardown; the repo-wide caller seat
  // `ERASURE_DOOR_CALLERS` (packages/db/src/erasure-door-callers.ts) holds
  // the execution sources for all three verbs.
  { symbol: "erasePerson", module: "delete-person.ts" },
  { symbol: "deleteCandidateAccount", module: "candidate-account.ts" },
  // Credential and connection revocation: with no bare revocation
  // stem in the name ledger (the person's own material verbs carry `grant`
  // and `withdraw`), the import wall is what holds a `revoke_connection` or
  // `revoke_session` spelling out — the verb, not the word.
  { symbol: "revokeOAuthConnectionForPerson", module: "oauth-tokens.ts" },
] as const;

/**
 * The canon's two person-only acts (docs/product-canon.md §5: accepting the
 * terms of service and account deletion), each as the db verb(s) the screen
 * composes, pinned by identity. The ledger is the MCP-side face of the rule;
 * the test below holds every verb to a row of {@link WALLED_DB_VERBS} and the
 * key set to exactly these two acts — a third act here, or a deletion verb
 * without a wall row, goes red at the ledger rather than in review.
 */
const CANON_PERSON_ONLY_ACTS = {
  deletion: ["deleteCandidateAccount", "erasePerson"],
  terms: ["recordLegalAcceptance"],
} as const;

/**
 * What keeps each move that the candidate instructions leave to the screen
 * (`CANDIDATE_SCREEN_ONLY_MOVES`) off the tool list: walled db verbs, stems of
 * the name ledger, the pair of refusal tools, or a suite of this directory.
 * The test below holds the keys to the list in the instructions and every
 * keeper to its row, so a move added to the text without a keeper, and a
 * keeper that was taken away under a move the text still lists, both go red
 * here. The list is longer than the canon's two acts above: it states what
 * the tool list lacks today, and claims no more.
 */
const SCREEN_ONLY_MOVE_KEEPERS: Record<
  string,
  { verbs?: readonly string[]; stems?: readonly string[]; refusalPair?: true; suite?: string }
> = {
  terms: { verbs: ["recordLegalAcceptance"], stems: ["legal", "terms"] },
  deletion: { verbs: ["deleteCandidateAccount", "erasePerson"] },
  refusalRemoval: { verbs: ["revokeCandidateRefusal"], refusalPair: true },
  fileUpload: { suite: "material-file-absence.test.ts" },
  setupCompletion: { verbs: ["markPersonOnboarded"], stems: ["onboard"] },
  signInAndConnections: {
    verbs: ["revokeOAuthConnectionForPerson"],
    stems: ["password", "passkey", "2fa", "credential", "oauth"],
  },
};

/** The tools whose name speaks of a refusal: the wall admits listing and adding, never removing. */
const refusalNamedTools = () =>
  productTools
    .map((tool) => tool.name)
    .filter((name) => /refus/i.test(name))
    .sort();

const SRC_DIR = fileURLToPath(new URL("./", import.meta.url));
const THIS_FILE = "governance-wall.test.ts";

describe("the governance wall over tool names", () => {
  it("no product tool name enters the decision vocabulary", () => {
    for (const tool of productTools) {
      for (const { pattern, wall } of FORBIDDEN_NAME_PATTERNS) {
        expect(
          pattern.test(tool.name),
          `${tool.name} must not name-match ${pattern} — the wall against ${wall}`,
        ).toBe(false);
      }
    }
  });

  it("the sweep is live: the exact walled-off verb names are absent (no vacuous regex)", () => {
    const names = new Set(productTools.map((tool) => tool.name));
    for (const walled of [
      "decide_for_person",
      "decide_for_team",
      "approve_access",
      "approve_permission",
      "grant_delegation",
      "revoke_delegation",
      "list_employer_decisions",
      "add_intent_visibility_exclusion",
      "revoke_intent_visibility_exclusion",
      "list_intent_visibility_exclusions",
      // Candidate-side ceremony verbs — together they exercise
      // every ceremony pattern above at least once.
      "change_password",
      "delete_passkey",
      "enable_2fa",
      "rotate_api_credential",
      "accept_oauth_consent",
      "list_oauth_connections",
      "record_consent",
      "complete_onboarding",
      // Legal-document acceptance spellings.
      "accept_terms",
      "record_legal_acceptance",
    ]) {
      expect(names.has(walled), `${walled} must not be registered`).toBe(false);
      // …and each negative control is really caught by the pattern ledger —
      // deleting a pattern row goes red HERE at its exercising name(s), not
      // silently vacuous.
      expect(
        FORBIDDEN_NAME_PATTERNS.some(({ pattern }) => pattern.test(walled)),
        `${walled} must match at least one FORBIDDEN_NAME_PATTERNS row`,
      ).toBe(true);
    }
    // …and the registry itself is non-empty (the loop above really ran).
    expect(names.size).toBeGreaterThan(0);
  });

  it("the ledger is narrow enough to admit the person's own share verbs (positive control)", () => {
    // The material share verbs carry the `grant` and `withdraw` stems the
    // person's own screen uses for the same acts. They are registered, and no
    // row matches them — so a row that widened back onto either stem goes red
    // here, at the verb it would wall, rather than in the next unit's review.
    const names = new Set(productTools.map((tool) => tool.name));
    for (const admitted of ["grant_material_share", "withdraw_material_share"]) {
      expect(names.has(admitted), `${admitted} must be registered`).toBe(true);
      expect(
        FORBIDDEN_NAME_PATTERNS.filter(({ pattern }) => pattern.test(admitted)).map(({ pattern }) =>
          String(pattern),
        ),
        `${admitted} must match no FORBIDDEN_NAME_PATTERNS row`,
      ).toEqual([]);
    }
  });

  it("employer exclusions expose only list and add without removal aliases", () => {
    // Removing a designation widens the person's match exposure, so it stays
    // human-UI-only (ADR-0137's revoke side, unchanged by the add-direction
    // revision). No name pattern walls the removal spelling — this identity
    // pin does, whatever the verb (revoke_refusal, delete_refusal,
    // remove_refusal, a clear verb): the refusal-named tool set is TWO names.
    expect(refusalNamedTools()).toEqual(["add_refusal", "list_refusals"]);
  });
});

describe("the governance wall over imports", () => {
  it("no module under packages/mcp/src imports a walled human-UI-only db verb", () => {
    const files = readdirSync(SRC_DIR, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
      .filter((entry) => entry.name !== THIS_FILE);
    expect(files.length).toBeGreaterThan(0);
    for (const entry of files) {
      const source = readFileSync(join(entry.parentPath, entry.name), "utf8");
      for (const { symbol } of WALLED_DB_VERBS) {
        expect(source.includes(symbol), `${entry.name} must not reference ${symbol}`).toBe(false);
      }
    }
  });

  it("the canon's two person-only acts are exactly terms and deletion, and every verb is walled", () => {
    expect(Object.keys(CANON_PERSON_ONLY_ACTS)).toEqual(["deletion", "terms"]);
    const walled = new Set<string>(WALLED_DB_VERBS.map((entry) => entry.symbol));
    for (const [act, verbs] of Object.entries(CANON_PERSON_ONLY_ACTS)) {
      expect(verbs.length, `${act} must name at least one db verb`).toBeGreaterThan(0);
      for (const verb of verbs) {
        expect(walled.has(verb), `${act}: ${verb} must be a WALLED_DB_VERBS row`).toBe(true);
      }
    }
    // The deletion act is BOTH doors by name — the candidate door and the
    // choke it composes — so a tool cannot reach erasure through either.
    expect([...CANON_PERSON_ONLY_ACTS.deletion]).toEqual(["deleteCandidateAccount", "erasePerson"]);
    expect([...CANON_PERSON_ONLY_ACTS.terms]).toEqual(["recordLegalAcceptance"]);
  });

  it("the sweep targets are real: @matchwire/db does export every walled verb", () => {
    // Liveness for the import sweep — if a verb were renamed, the sweep
    // above would pass vacuously; this pins each needle to the real export.
    for (const { symbol, module } of WALLED_DB_VERBS) {
      const source = readFileSync(
        fileURLToPath(new URL(`../../db/src/${module}`, import.meta.url)),
        "utf8",
      );
      expect(source, `${module} must export ${symbol}`).toContain(
        `export async function ${symbol}`,
      );
    }
  });
});

describe("the moves the candidate instructions leave to the screen", () => {
  it("the instructions list exactly the moves of the ledger, and every keeper of a move is still in place", () => {
    expect(Object.keys(CANDIDATE_SCREEN_ONLY_MOVES).sort()).toEqual(
      Object.keys(SCREEN_ONLY_MOVE_KEEPERS).sort(),
    );
    const walled = new Set<string>(WALLED_DB_VERBS.map((entry) => entry.symbol));
    const stems = new Set(FORBIDDEN_NAME_PATTERNS.map(({ pattern }) => pattern.source));
    const suites = new Set(readdirSync(SRC_DIR));
    for (const [move, keeper] of Object.entries(SCREEN_ONLY_MOVE_KEEPERS)) {
      const kept =
        (keeper.verbs?.length ?? 0) +
        (keeper.stems?.length ?? 0) +
        (keeper.refusalPair === true ? 1 : 0) +
        (keeper.suite === undefined ? 0 : 1);
      expect(kept, `${move} must name what keeps it off the tool list`).toBeGreaterThan(0);
      for (const verb of keeper.verbs ?? []) {
        expect(walled.has(verb), `${move}: ${verb} must be a WALLED_DB_VERBS row`).toBe(true);
      }
      for (const stem of keeper.stems ?? []) {
        expect(stems.has(stem), `${move}: /${stem}/ must be a FORBIDDEN_NAME_PATTERNS row`).toBe(
          true,
        );
      }
      if (keeper.refusalPair === true) {
        expect(refusalNamedTools(), `${move}: no tool removes a refusal`).toEqual([
          "add_refusal",
          "list_refusals",
        ]);
      }
      if (keeper.suite !== undefined) {
        expect(suites.has(keeper.suite), `${move}: ${keeper.suite} must exist`).toBe(true);
        // A suite that was emptied or skipped keeps nothing. Comments are not cases.
        const source = readFileSync(`${SRC_DIR}${keeper.suite}`, "utf8")
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/\/\/.*$/gm, "");
        expect(source, `${move}: ${keeper.suite} must hold a case`).toMatch(/\bit(\.each)?\(/);
        expect(source, `${move}: ${keeper.suite} must skip nothing`).not.toMatch(
          /\.(skip|skipIf|runIf|todo|only|fails)\b|\bx(it|describe|test)\b/,
        );
      }
    }
  });

  it("the candidate variant names every move of the list", () => {
    for (const phrase of Object.values(CANDIDATE_SCREEN_ONLY_MOVES)) {
      expect(CANDIDATE_INSTRUCTIONS).toContain(phrase);
    }
  });
});
