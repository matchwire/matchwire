import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { generatedNames } from "./testing/generated-names";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const guardFile = fileURLToPath(import.meta.url);

// Split each name so a global replacement of a retired identifier cannot
// silently change the test that detects it.
const STAFF_DECIDE_CALL = "decideApproval" + "(";
const GRANT_VERB = "grant" + "Approver";
const REVOKE_VERB = "revoke" + "Approver";
const LIST_GRANTS = "listApprover" + "Grants";
const LIST_PEOPLE = "listApprover" + "People";
const HAS_GRANT = "hasActiveApprover" + "Grant";
const GRANTS_SNAKE = "approver_" + "grants";
const GRANTS_CAMEL = "approver" + "Grants";
const ROLE_SNAKE = "decision_" + "approver";
const ROLE_CAMEL = "decision" + "Approver";
const DELEGATION_REQUEST = "requestPostingDelegation" + "Approval";
const DELEGATION_STATE = "PostingDelegation" + "State";
const DELEGATION_LOAD = "loadPosting" + "Delegation";
const HIRE_ENVELOPE = "hire_approval_" + "pending";
const HIRE_FILE = "fileHireApproval" + "AndRefuse";
const HIRE_STATE = "hire" + "ApprovalState";
const REQUIRES_DECISION = "requiresApproval" + "Decision";
const INBOX_READ = "listApprovalInbox" + "Entries";
const OPEN_READ = "listOpenApproval" + "Requests";
const APPROVERS_ROUTE = "org/" + "approvers";
const GATE_FACTORY = "approvalGate" + "ForViewer";
const GATE_DEFAULT = "denied" + "ApprovalGate";
const GATE_ERROR = "Approval" + "DeniedError";
const GATE_SENTENCE = "STANDING_APPROVAL" + "_SENTENCE";
const GATE_CLAUSE = "EMPLOYER_ARM_DELEGATION" + "_CLAUSE";
const GATE_CONNECT_SENTENCE = "CONNECT_TIME_DELEGATION" + "_SENTENCE";
const GATE_PUBLISH_FACT = "jobDelegation" + "Active";
const GATE_PUBLISH_REASON = "delegation_" + "inactive";
const GATE_UNCONFIGURED = "approval_" + "unconfigured";
const CEREMONY_FILE = "request" + "Approval(";
const CEREMONY_DECIDE = "decideApproval" + "AsSubject";
const CEREMONY_READ = "getApproval" + "State";
const CEREMONY_LIST = "list_approval_" + "requests";
const CEREMONY_PROFILE_SENTINEL = "PROFILE_APPROVAL_" + "JOB_ID";
const CEREMONY_WEBHOOK_SENTINEL = "PERSON_WEBHOOK_APPROVAL_" + "JOB_ID";
const CEREMONY_POSTING_REF = "jobPosting" + "ApprovalRef";
const PERMISSION_ASK = "request_" + "permission";
const PERMISSION_FILE = "fileDelegation" + "Request";
const PERMISSION_DECIDE = "decideDelegation" + "Request";
const MATRIX = "grantable" + "VerbsFor";
const MATERIAL_REASON = "beyond_" + "delegation";
const MATERIAL_ANSWER = "answerMaterialRequest" + "WithinDelegation";
const ONE_SHOT_TRIGGER = "approval_requests_" + "one_shot";
const ONE_SHOT_TRIGGER_CAMEL = "approvalRequests" + "OneShot";
const REQUESTS_KIND_CHECK = "approval_requests_" + "kind_check";
const REQUESTS_KIND_CHECK_CAMEL = "approvalRequests" + "KindCheck";
const DECISIONS_KIND_CHECK = "approval_decisions_" + "kind_check";
const DECISIONS_KIND_CHECK_CAMEL = "approvalDecisions" + "KindCheck";
const REQUESTS_TABLE_SNAKE = "candidate_delegation_" + "requests";
const REQUESTS_TABLE_CAMEL = "candidateDelegation" + "Requests";
const REQUESTS_ROW_TYPE = "CandidateDelegation" + "Request";
const MATRIX_CHECK = "no_internal_" + "continue";
const REQUEST_STATUS_SCHEMA = "delegationRequest" + "StatusSchema";
const SUBJECT_CLIENT_SNAKE = "subject_" + "client_id";
const SUBJECT_CLIENT_CAMEL = "subject" + "ClientId";
const SUBJECT_CLIENT_NAME = "subject" + "ClientName";
const SUBJECT_KINDS = "DELEGATION_" + "SUBJECT_KINDS";
const SUBJECT_KIND_TYPE = "Delegation" + "SubjectKind";
const SUBJECT_SCHEMA = "delegation" + "SubjectSchema";
const SUBJECT_CHECK = "candidate_standing_delegations_" + "subject_client_check";
const SUBJECT_UNIQUE = "candidate_standing_delegations_" + "active_subject_unique";
// The retired carrier type `DelegationSubject` — a prefix of the two names
// above, so a hit on either reports under each. The choke's retired
// `subject: { kind }` argument has no token: its literal is a substring of
// the settings tab's rejected-grammar fixture (`subjectKind: "internal_agent"`,
// a 400 pin), and the compiler already refuses the excess property.
const SUBJECT_TYPE = "Delegation" + "Subject";

/**
 * The list includes stored role values, SQL names, routes and tool names.
 * Check both snake and camel forms regardless of case (ADR-0264).
 */
const TOKENS = [
  STAFF_DECIDE_CALL,
  GRANT_VERB,
  REVOKE_VERB,
  LIST_GRANTS,
  LIST_PEOPLE,
  HAS_GRANT,
  GRANTS_SNAKE,
  GRANTS_CAMEL,
  ROLE_SNAKE,
  ROLE_CAMEL,
  DELEGATION_REQUEST,
  DELEGATION_STATE,
  DELEGATION_LOAD,
  HIRE_ENVELOPE,
  HIRE_FILE,
  HIRE_STATE,
  REQUIRES_DECISION,
  INBOX_READ,
  OPEN_READ,
  APPROVERS_ROUTE,
  GATE_FACTORY,
  GATE_DEFAULT,
  GATE_ERROR,
  GATE_SENTENCE,
  GATE_CLAUSE,
  GATE_CONNECT_SENTENCE,
  GATE_PUBLISH_FACT,
  GATE_PUBLISH_REASON,
  GATE_UNCONFIGURED,
  CEREMONY_FILE,
  CEREMONY_DECIDE,
  CEREMONY_READ,
  CEREMONY_LIST,
  CEREMONY_PROFILE_SENTINEL,
  CEREMONY_WEBHOOK_SENTINEL,
  CEREMONY_POSTING_REF,
  PERMISSION_ASK,
  PERMISSION_FILE,
  PERMISSION_DECIDE,
  MATRIX,
  MATERIAL_REASON,
  MATERIAL_ANSWER,
  ONE_SHOT_TRIGGER,
  ONE_SHOT_TRIGGER_CAMEL,
  REQUESTS_KIND_CHECK,
  REQUESTS_KIND_CHECK_CAMEL,
  DECISIONS_KIND_CHECK,
  DECISIONS_KIND_CHECK_CAMEL,
  REQUESTS_TABLE_SNAKE,
  REQUESTS_TABLE_CAMEL,
  REQUESTS_ROW_TYPE,
  MATRIX_CHECK,
  REQUEST_STATUS_SCHEMA,
  SUBJECT_CLIENT_SNAKE,
  SUBJECT_CLIENT_CAMEL,
  SUBJECT_CLIENT_NAME,
  SUBJECT_KINDS,
  SUBJECT_KIND_TYPE,
  SUBJECT_SCHEMA,
  SUBJECT_CHECK,
  SUBJECT_UNIQUE,
  SUBJECT_TYPE,
] as const;

/**
 * Tokens `text` carries (case-insensitive), in report order. The staff
 * decide verb is anchored on its call form (`decideApproval(`), so the
 * subject verb's spelling — itself banned now — is matched by its own token.
 */
function retiredTokensIn(text: string): string[] {
  const lower = text.toLowerCase();
  return TOKENS.filter((token) => lower.includes(token.toLowerCase()));
}

const SOURCE_ROOTS = ["apps", "packages"] as const;
const SOURCE_EXTENSIONS = [".ts", ".tsx"] as const;

// The walk leaves alone what this task's inputs leave out (docs/decisions/0062).
const GENERATED = generatedNames();

function sourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (GENERATED.directories.has(entry.name)) continue;
      files.push(...sourceFiles(full));
    } else if (
      entry.isFile() &&
      !GENERATED.files.has(entry.name) &&
      SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))
    ) {
      files.push(full);
    }
  }
  return files;
}

// A repo-wide scan costs more than an ordinary test, so this sweep declares a
// budget above the shared floor (docs/decisions/0178). File-local because the
// floor's drift guard resolves an identifier only through a same-file `const`.
const SWEEP_TIMEOUT_MS = 60_000;

// Read during collection so filesystem latency stays outside each test's timeout.
const REAL_SOURCE_FILES = new Map(
  SOURCE_ROOTS.map((root) => [root, sourceFiles(join(repoRoot, root))] as const),
);
const REAL_SOURCE_TEXT = new Map<string, string>();
for (const files of REAL_SOURCE_FILES.values()) {
  for (const file of files) REAL_SOURCE_TEXT.set(file, readFileSync(file, "utf8"));
}

describe("retired access identifiers", () => {
  it(
    "no app/package source reintroduces the retired identifiers",
    () => {
      const offenders: string[] = [];
      for (const [file, text] of REAL_SOURCE_TEXT) {
        if (file === guardFile) continue;
        const rel = relative(repoRoot, file);
        for (const token of retiredTokensIn(text)) {
          offenders.push(`${rel}: ${token}`);
        }
      }
      expect(offenders).toEqual([]);
    },
    SWEEP_TIMEOUT_MS,
  );

  it(
    "the scan set is the declared one, and every root and extension contributes (anti-vacuity: scope)",
    () => {
      // Identity of the scoping lists, not a floor: emptying or narrowing any
      // of these must turn this test red, not leave the sweep silently green.
      expect(SOURCE_ROOTS).toEqual(["apps", "packages"]);
      expect(SOURCE_EXTENSIONS).toEqual([".ts", ".tsx"]);

      const byRoot = REAL_SOURCE_FILES;
      for (const root of SOURCE_ROOTS) {
        expect(byRoot.get(root)?.length ?? 0).toBeGreaterThan(0);
      }
      // Both extensions must actually contribute across the swept union —
      // narrowing to .ts alone (dropping every component) must go red here.
      const all = SOURCE_ROOTS.flatMap((root) => byRoot.get(root) ?? []);
      for (const ext of SOURCE_EXTENSIONS) {
        expect(all.some((file) => file.endsWith(ext))).toBe(true);
      }
      // The walk read non-trivial content (a sweep over empty files proves nothing).
      expect(all.some((file) => readFileSync(file, "utf8").length > 1000)).toBe(true);
    },
    SWEEP_TIMEOUT_MS,
  );
});
