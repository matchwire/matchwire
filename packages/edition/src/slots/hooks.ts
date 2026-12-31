import { getExtensionBundle, hasExtension } from "../registry";
import { declareExtensionSlot, type ExtensionBundleSlot, isRecord } from "./slot";

/** A before-write hook's answer: let the write through, or refuse it with a typed code. */
export type WriteVerdict<TCode extends string = string> =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: TCode };

/**
 * A check an EE module runs BEFORE a core write. It can only refuse: the core
 * performs the write itself, and with no hook registered nothing is refused.
 *
 * `check` (like `run` below) is a function PROPERTY on purpose: a method
 * signature is checked bivariantly, which would let a hook that needs more
 * than the slot's `TInput` register without a type error.
 */
export interface BeforeWriteHook<TInput, TCode extends string = string> {
  /** Names the hook in errors. */
  readonly id: string;
  readonly check: (input: TInput) => Promise<WriteVerdict<TCode>>;
}

/**
 * Work an EE module does AFTER a core write has committed. It cannot undo or
 * fail that write: see {@link runAfterCommitHooks} for the one fail-soft rule.
 */
export interface AfterCommitHook<TInput> {
  /** Names the hook in failure reports. */
  readonly id: string;
  readonly run: (input: TInput) => Promise<void>;
}

/** What `runAfterCommitHooks` hands the host when a hook could not complete. */
export interface AfterCommitHookFailure {
  readonly slotId: string;
  /** `null` when the failing entry could not be identified. */
  readonly hookId: string | null;
  readonly error: unknown;
}

function hookIdOf(item: unknown): string | null {
  return isRecord(item) && typeof item.id === "string" && item.id !== "" ? item.id : null;
}

function isVerdict(value: unknown): value is WriteVerdict {
  if (!isRecord(value)) return false;
  if (value.ok === true) return true;
  return value.ok === false && typeof value.code === "string" && value.code !== "";
}

/**
 * Ask every registered hook, in registration order, whether the write may
 * proceed. The first refusal is returned as the hook gave it and the remaining
 * hooks are not asked; with no hook registered (community) the answer is always
 * `{ ok: true }`.
 *
 * Fail-closed: a hook that throws, a malformed entry, or an answer that is
 * neither verdict shape rejects — the caller must not write on a check it could
 * not complete, or a policy would lapse silently for as long as the fault
 * lasts. The whole bundle is validated before the first hook runs.
 */
export async function runBeforeWriteHooks<TInput, TCode extends string>(
  slot: ExtensionBundleSlot<BeforeWriteHook<TInput, TCode>>,
  input: TInput,
): Promise<WriteVerdict<TCode>> {
  const bundle: readonly unknown[] = getExtensionBundle(slot);
  // `entries()` visits holes too; `forEach` would skip a sparse slot unchecked.
  for (const [index, item] of bundle.entries()) {
    if (hookIdOf(item) === null || typeof (item as { check?: unknown }).check !== "function") {
      throw new Error(
        `Before-write slot "${slot.id}" carries a malformed entry (item ${index}) — each ` +
          "entry is { id: non-empty string, check: function }. The write is refused.",
      );
    }
  }
  for (const hook of bundle as readonly BeforeWriteHook<TInput, TCode>[]) {
    let verdict: unknown;
    try {
      verdict = await hook.check(input);
    } catch (error) {
      throw new Error(
        `Before-write hook "${hook.id}" of slot "${slot.id}" threw — the write is refused ` +
          "rather than let through unchecked.",
        { cause: error },
      );
    }
    if (!isVerdict(verdict)) {
      throw new Error(
        `Before-write hook "${hook.id}" of slot "${slot.id}" answered with neither ` +
          "{ ok: true } nor { ok: false, code } — the write is refused.",
      );
    }
    if (!verdict.ok) return verdict as WriteVerdict<TCode>;
  }
  return { ok: true };
}

/**
 * Run every registered hook, in registration order, after the caller's write
 * has committed. The fail-soft rule lives HERE and nowhere else — callers write
 * no try/catch: a hook that throws, a malformed entry, or a registered value
 * that is not an array is reported through `onFailure` and the remaining hooks
 * still run (only an array that cannot itself be read ends the run early, after
 * one report); the returned promise never rejects for any of those, and an
 * `onFailure` that throws — or returns a promise that rejects — is swallowed
 * too. The host wires `onFailure` to its own error channel, so a failure is
 * visible without stopping what committed.
 *
 * The one thing that does throw is a call before `loadEdition()`: that is a
 * boot-order mistake, not a hook failure, and is never read as community.
 */
export async function runAfterCommitHooks<TInput>(
  slot: ExtensionBundleSlot<AfterCommitHook<TInput>>,
  input: TInput,
  onFailure: (failure: AfterCommitHookFailure) => void,
): Promise<void> {
  // Hard-errors before load; an unregistered slot has nothing to run.
  if (!hasExtension(slot)) return;
  const report = (hookId: string | null, error: unknown): void => {
    try {
      // Typed as returning nothing, but an async reporter is assignable to it:
      // adopt whatever came back so its rejection is swallowed as well.
      const outcome: unknown = onFailure({ slotId: slot.id, hookId, error });
      Promise.resolve(outcome).catch(() => {});
    } catch {
      // The reporter failing must not fail what already committed.
    }
  };
  let bundle: readonly unknown[];
  try {
    bundle = getExtensionBundle(slot);
  } catch (error) {
    report(null, error);
    return;
  }
  // Every read of the bundle is inside a try, so a throwing accessor is never
  // a way out of the fail-soft rule. One on an entry is that hook's failure and
  // the next hook runs; one on the array itself (the outer try) is reported
  // once and ends the run, because there is nothing left to iterate.
  try {
    for (const [index, item] of bundle.entries()) {
      let hookId: string | null = null;
      try {
        hookId = hookIdOf(item);
        const run: unknown = isRecord(item) ? item.run : undefined;
        if (hookId === null || typeof run !== "function") {
          throw new Error(
            `After-commit slot "${slot.id}" carries a malformed entry (item ${index}) — each ` +
              "entry is { id: non-empty string, run: function }.",
          );
        }
        await run.call(item, input);
      } catch (error) {
        report(hookId, error);
      }
    }
  } catch (error) {
    report(null, error);
  }
}

/**
 * What the authentication tab hands the hooks before it deletes one of the
 * organization's identity providers: the organization and the provider row's
 * id — the id the delete intent itself receives, not the provider's slug.
 */
export interface StaffSsoProviderDeleteInput {
  readonly organizationId: string;
  readonly id: string;
}

/**
 * The before-write hooks the authentication tab asks before deleting an
 * identity provider. Community registers nothing and every deletion goes
 * through; a module refuses with a code of its own, and the sentence for the
 * code is asked of the web fragment point `org-auth.refusal`
 * (./web-fragments.ts).
 */
export const orgAuthBeforeProviderDeleteSlot: ExtensionBundleSlot<
  BeforeWriteHook<StaffSsoProviderDeleteInput>
> = declareExtensionSlot("org-auth-before-provider-delete");

/** A candidate account closes while the person keeps their staff identity. */
export interface CandidateAccountClose {
  readonly personId: string;
  /** Use the caller's open transaction for all writes. Do not take another connection. */
  readonly db: unknown;
}

/** Runs before the candidate sweep. Full erasure has its own hook and never runs this one. */
export const candidateAccountCloseBeforeSweepSlot: ExtensionBundleSlot<
  BeforeWriteHook<CandidateAccountClose>
> = declareExtensionSlot("candidate-account-close-before-sweep");

/**
 * What the person-erasure choke point (ADR-0092) hands the hooks inside its
 * transaction, after the refusals (an unknown person, the last admin) and
 * before the non-DB edges and the sweep: the person's id and the opaque
 * subject token their credentials were minted under — the token IS the
 * person's identity to a credential store, and the sweep destroys the
 * mapping between the two — and the transaction itself, as `db`.
 */
export interface PersonErasure {
  readonly personId: string;
  readonly subjectToken: string;
  /**
   * The erasure's open transaction — `@matchwire/db`'s handle, typed
   * `unknown` because this package cannot name it. A hook reads and writes
   * through it and takes no other connection (docs/decisions/0265), so what
   * it writes commits with the erasure and rolls back with it.
   */
  readonly db: unknown;
}

/**
 * The before-write hooks the data layer runs before it sweeps a person. A
 * module that holds credentials under the person's token revokes them here,
 * through the transaction it is handed, so an erased person's agent cannot
 * keep authenticating and a person the erasure did not
 * remove keeps their credentials;
 * community registers nothing and holds no such credential. A refusal or a
 * throw is not an erasure refusal in the core's vocabulary — a module has no
 * standing to keep a person — it is a failure that rolls the transaction
 * back, and the erasure is retried.
 */
export const personErasureBeforeSweepSlot: ExtensionBundleSlot<BeforeWriteHook<PersonErasure>> =
  declareExtensionSlot("person-erasure-before-sweep");

/**
 * One committed milestone of a pair, as the data layer announces it after
 * the transaction that wrote it: the pair's mutual opening (over a job, or
 * on the agreed terms with `jobId: null`), or the candidacy's first
 * interview confirmation on a job. `organizationId` is the organization of
 * the row that was written, never the caller's.
 */
export interface PairMilestone {
  readonly organizationId: string;
  readonly jobId: string | null;
  readonly event: "mutual_opening" | "interview_confirmed";
}

/**
 * The after-commit hooks the data layer runs once a pair milestone has
 * committed — read from `@matchwire/db`'s one announcing seam, so the five
 * outermost writers (the interest verb, the proposal, the answer to a terms
 * proposal, the matched-candidate picker's send and the interview confirm)
 * announce from one place and no caller has to. Community registers nothing
 * and the announcement goes nowhere; a module reacts in a transaction of its
 * own, never in the one that committed.
 */
export const pairMilestoneAfterCommitSlot: ExtensionBundleSlot<AfterCommitHook<PairMilestone>> =
  declareExtensionSlot("pair-milestone-after-commit");

/** One confirmed write. A repeated write can have the same row and timestamp. */
export type SelectionCommit = {
  readonly occurrenceId: string;
  readonly organizationId: string;
  readonly personId: string;
  readonly occurredAt: string;
} & (
  | { readonly event: "terms_proposed"; readonly agreementId: string; readonly rearmed: boolean }
  | {
      readonly event: "interview_continued";
      readonly candidacyId: string;
      readonly slotId: string;
      readonly previouslyContinued: boolean;
    }
);

export const selectionAfterCommitSlot: ExtensionBundleSlot<AfterCommitHook<SelectionCommit>> =
  declareExtensionSlot("selection-after-commit");

/**
 * One organization the self-serve signup issued, as the data layer announces
 * it after the transaction that consumed the verification token and wrote the
 * organization, its founder's membership and the staff account. The
 * organization's id and nothing else: a hook that wants more reads the
 * committed rows itself, so nothing about the founder — email, name, token —
 * travels to a module or onward to what the module reports through.
 */
export interface OrgSignupIssuance {
  readonly organizationId: string;
}

/**
 * The after-commit hooks the data layer runs once a self-serve signup's
 * issuance has committed (`completeOrgSignup`): what the edition does for a
 * newly issued organization — community registers nothing and the signup is
 * complete as it stands; a module reacts in a transaction of its own, never
 * in the one that committed. A refused completion (a dead token, an email
 * that gained a staff account meanwhile) issues nothing and announces
 * nothing.
 */
export const orgSignupAfterIssuanceSlot: ExtensionBundleSlot<AfterCommitHook<OrgSignupIssuance>> =
  declareExtensionSlot("org-signup-after-issuance");

/** `unknown`: the job or organization is older than the record of first publications. */
type PublicationOrder = "first" | "later" | "unknown";

/** A draft insert or a transition onto the market. Never the posting or the request. */
export interface JobPostingCommit {
  readonly event: "created" | "published";
  readonly jobId: string;
  readonly organizationId: string;
  readonly personId: string | null;
  readonly source: "ui" | "import" | "mcp" | null;
  /** UTC ISO timestamp of the write, with six fractional digits. */
  readonly writtenAt: string;
  /** Decimal xid8. Compare numerically to break ties in writtenAt. */
  readonly transactionId: string;
  /** Whether this publication is the job's first. Set on every `published` event. Missing means `unknown`. */
  readonly jobPublication?: PublicationOrder;
  /** Whether it is the organization's first. Set on every `published` event. Missing means `unknown`. */
  readonly organizationPublication?: PublicationOrder;
  /** An action's ephemeral WeakMap key, shared only by its own commits. */
  readonly operation: object | null;
}

interface JobPreparation {
  /** Begin checking the authenticated request before the write. Never retain it or read its body. */
  readonly prepare?: (input: {
    readonly request: Request;
    readonly personId: string;
    readonly organizationId: string;
    readonly operation: object;
  }) => Promise<void>;
}
export const jobPostingAfterCommitSlot: ExtensionBundleSlot<
  AfterCommitHook<JobPostingCommit> & JobPreparation
> = declareExtensionSlot("job-posting-after-commit");

export interface JobListingCommit {
  readonly personId: string;
  readonly organizationId: string;
  readonly jobId: string;
  readonly publicVersion: number;
  readonly writtenAt: string;
  readonly source: "ui" | "mcp";
  readonly operation: object | null;
}
export const jobListingAfterCommitSlot: ExtensionBundleSlot<
  AfterCommitHook<JobListingCommit> & JobPreparation
> = declareExtensionSlot("job-listing-after-commit");

/** Transitions in one candidate write. A later restart is also a transition. */
export interface CandidateProfileCommit {
  readonly personId: string;
  readonly version: number;
  /** Null if onboarding completed before a first profile version existed. */
  readonly versionId: string | null;
  readonly materialAdded: boolean;
  readonly onboardingCompleted: boolean;
  readonly matchingReady: boolean;
  readonly writtenAt: string;
  readonly source: "ui" | "import" | "mcp";
  readonly operation: object | null;
}

export const candidateProfileAfterCommitSlot: ExtensionBundleSlot<
  AfterCommitHook<CandidateProfileCommit> & {
    /** Begin checks after authentication. Never retain the request or consume its body. */
    readonly prepare?: (input: {
      readonly request: Request;
      readonly personId: string;
      readonly operation: object;
    }) => Promise<void>;
  }
> = declareExtensionSlot("candidate-profile-after-commit");

/** Account creation, interactive login and first completion for a particular membership. */
export type AccountCommit = {
  readonly personId: string;
  readonly writtenAt: string;
  readonly operation: object | null;
} & (
  | {
      readonly event: "login";
      readonly realm: "staff" | "candidate";
      readonly accountId: string;
      /** Lowercase hex SHA-256 of the session cookie's `name=value` pair the completing answer set. */
      readonly session?: string;
    }
  | { readonly event: "staff_invited"; readonly realm: "staff"; readonly accountId: string }
  | {
      readonly event: "candidate_created";
      readonly realm: "candidate";
      readonly accountId: string;
      /** As on `login`. Absent when the registration set no session. */
      readonly session?: string;
    }
  | {
      readonly event: "organization_created";
      readonly realm: "staff";
      readonly organizationId: string;
      readonly accountId: string;
      readonly requestId: string;
      readonly appliedAt: string;
    }
  | {
      readonly event: "staff_onboarded";
      readonly realm: "staff";
      readonly organizationId: string;
      readonly membershipId: string;
    }
);

export const accountAfterCommitSlot: ExtensionBundleSlot<
  AfterCommitHook<AccountCommit> & {
    /** Request-local preparation only. Never retain the request or consume its body. */
    readonly prepare?: (input: {
      readonly event: AccountCommit["event"];
      /** Only an explicit registration submission starts a signup. */
      readonly signupStart?: {
        readonly startedAt: string;
      } & (
        | { readonly realm: "candidate"; readonly entry: "candidate" }
        | { readonly realm: "staff"; readonly entry: "organization" | "invitation" }
      );
      readonly operation: object;
      readonly request: Request;
    }) => Promise<void>;
    /** Authorize remembering only that a live two-factor challenge began interactively. */
    readonly challenge?: (input: {
      readonly realm: "candidate" | "staff";
      readonly request: Request;
      readonly allow: () => void;
    }) => Promise<void>;
    /** Link the start to this exact revision of a pending application. */
    readonly applied?: (input: {
      readonly requestId: string;
      readonly appliedAt: string;
      readonly operation: object;
    }) => Promise<void>;
  }
> = declareExtensionSlot("account-after-commit");

/** An OAuth account as resolved by the issuing store. Never the credential itself. */
export type McpPrincipal =
  | { readonly realm: "candidate"; readonly accountId: string; readonly personId: string }
  | {
      readonly realm: "staff";
      readonly organizationId: string;
      readonly membershipId: string;
      readonly accountId: string;
      readonly personId: string;
    };

type McpRequest = McpPrincipal & { readonly operation: object; readonly gpc: boolean };
export type McpActivity = McpRequest & {
  readonly event: "issued" | "initialized" | "read";
  readonly occurredAt: string;
};

export const mcpActivitySlot: ExtensionBundleSlot<
  AfterCommitHook<McpActivity> & {
    readonly prepare?: (input: McpRequest) => Promise<void>;
  }
> = declareExtensionSlot("mcp-activity");

export function beginMcpOperation(principal: McpPrincipal | undefined, gpc: boolean) {
  if (!principal || !hasExtension(mcpActivitySlot)) return;
  const operation = Object.freeze({});
  const request = Object.freeze({ ...principal, operation, gpc });
  const failed = () => console.error("MCP activity hook failed");
  async function prepare() {
    for (const hook of getExtensionBundle(mcpActivitySlot)) {
      try {
        void hook.prepare?.(request).catch(failed);
      } catch {
        failed();
      }
    }
  }
  void prepare().catch(failed);
  return {
    operation,
    announce(event: McpActivity["event"], occurredAt = new Date().toISOString()) {
      void runAfterCommitHooks(
        mcpActivitySlot,
        Object.freeze({ ...request, event, occurredAt }),
        failed,
      );
    },
  };
}

/** A response contained anonymous history. No implication that a human saw it. */
export type AnonymousProfileReturn = {
  readonly organizationId: string;
  readonly occurredAt: string;
} & (
  | {
      readonly channel: "web";
      readonly surface: "candidate-detail" | "evaluation-request-candidate";
      readonly personId: string;
    }
  | {
      readonly channel: "mcp";
      readonly surface: "match" | "list_matched_candidates" | "list_job_interests";
      readonly personToken: string;
    }
  | {
      readonly channel: "mcp";
      readonly surface: "get_evaluation_request_candidate";
      readonly personId: string;
    }
);

export const anonymousProfileReturnSlot: ExtensionBundleSlot<
  AfterCommitHook<AnonymousProfileReturn>
> = declareExtensionSlot("anonymous-profile-return");

export function announceAnonymousProfileReturn(event: AnonymousProfileReturn): void {
  void runAfterCommitHooks(anonymousProfileReturnSlot, Object.freeze(event), () =>
    console.error("Anonymous profile return hook failed"),
  );
}
