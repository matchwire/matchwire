import {
  type AccountCommit,
  accountAfterCommitSlot,
  getExtensionBundle,
  hasExtension,
  runAfterCommitHooks,
} from "@matchwire/edition";

// Start in auth middleware, before the library assigns the account creation time.
// The user hook also handles an entry that skipped middleware.
const registrations = new WeakMap<Request, object>();

function signupStart(event: AccountCommit["event"]) {
  const startedAt = new Date().toISOString();
  switch (event) {
    case "candidate_created":
      return { startedAt, realm: "candidate", entry: "candidate" } as const;
    case "staff_invited":
      return { startedAt, realm: "staff", entry: "invitation" } as const;
    case "organization_created":
      return { startedAt, realm: "staff", entry: "organization" } as const;
    default:
      return;
  }
}

export function beginAccountOperation(
  request: Request,
  event: AccountCommit["event"],
  intent?: "signup",
) {
  if (!hasExtension(accountAfterCommitSlot)) return;
  if (event === "candidate_created") {
    const current = registrations.get(request);
    if (current) return current;
  }
  const operation = Object.freeze({});
  if (event === "candidate_created") registrations.set(request, operation);
  const start = intent && signupStart(event);
  const input = Object.freeze({
    request,
    operation,
    event,
    ...(start && { signupStart: Object.freeze(start) }),
  });
  const failed = () => console.error("Account preparation failed");
  async function prepare() {
    for (const hook of getExtensionBundle(accountAfterCommitSlot)) {
      try {
        void hook.prepare?.(input).catch(failed);
      } catch {
        failed();
      }
    }
  }
  void prepare().catch(failed);
  return operation;
}

export function linkApplication(
  operation: object,
  { requestId, appliedAt }: { requestId: string; appliedAt: string },
) {
  const input = Object.freeze({ operation, requestId, appliedAt });
  const failed = () => console.error("Application hook failed");
  async function announce() {
    for (const hook of getExtensionBundle(accountAfterCommitSlot)) {
      try {
        void hook.applied?.(input).catch(failed);
      } catch {
        failed();
      }
    }
  }
  void announce().catch(failed);
}

// A registration through an entrance that also sets the session waits for
// that endpoint's answer, so the notice can name the session it issued.
const awaitingSession = new WeakSet<Request>();
const held = new WeakMap<Request, Extract<AccountCommit, { event: "candidate_created" }>>();

export function awaitSession(request: Request) {
  if (hasExtension(accountAfterCommitSlot)) awaitingSession.add(request);
}

export function releaseCandidateRegistration(request: Request, session: () => string | undefined) {
  awaitingSession.delete(request);
  const fact = held.get(request);
  if (!fact) return;
  held.delete(request);
  const evidence = session();
  announceCandidateRegistration({ ...fact, ...(evidence && { session: evidence }) });
}

function announceCandidateRegistration(fact: AccountCommit) {
  void runAfterCommitHooks(accountAfterCommitSlot, Object.freeze(fact), () =>
    console.error("Account after-commit hook failed"),
  );
}

export function finishCandidateRegistration(
  accountId: string,
  personId: string,
  createdAt: Date,
  request?: Request,
) {
  if (!hasExtension(accountAfterCommitSlot)) return;
  const operation = request && registrations.get(request);
  if (request) registrations.delete(request);
  const fact = {
    event: "candidate_created" as const,
    realm: "candidate" as const,
    accountId,
    personId,
    writtenAt: createdAt.toISOString(),
    operation: operation ?? null,
  };
  if (request && awaitingSession.has(request)) held.set(request, fact);
  else announceCandidateRegistration(fact);
}
