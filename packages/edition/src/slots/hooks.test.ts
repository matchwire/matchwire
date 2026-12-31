import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { loadEdition } from "../loader";
import type { EditionRegistry } from "../registry";
import { loadInlineEdition, resetEditionState } from "../testing";
import {
  type AnonymousProfileReturn,
  announceAnonymousProfileReturn,
  anonymousProfileReturnSlot,
  type McpActivity,
  type AccountCommit,
  type selectionAfterCommitSlot,
  type accountAfterCommitSlot,
  type AfterCommitHook,
  type AfterCommitHookFailure,
  type BeforeWriteHook,
  type CandidateAccountClose,
  candidateAccountCloseBeforeSweepSlot,
  type CandidateProfileCommit,
  type JobListingCommit,
  type JobPostingCommit,
  orgAuthBeforeProviderDeleteSlot,
  type PersonErasure,
  personErasureBeforeSweepSlot,
  type OrgSignupIssuance,
  orgSignupAfterIssuanceSlot,
  runAfterCommitHooks,
  runBeforeWriteHooks,
  type StaffSsoProviderDeleteInput,
  type WriteVerdict,
} from "./hooks";
import { editionMetadataSlot } from "./metadata";
import { declareExtensionSlot, type ExtensionBundleSlot } from "./slot";

interface Input {
  readonly subjectId: string;
}
type Code = "still_required" | "other_reason";
type Before = BeforeWriteHook<Input, Code>;
type After = AfterCommitHook<Input>;

const METADATA = { name: "@matchwire/hooks-test", version: "0.0.1" };
const INPUT: Input = { subjectId: "subject-1" };

async function loadWith<T>(slot: ExtensionBundleSlot<T>, bundle: unknown): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, METADATA);
    // A separately built module is a runtime boundary: its types are not ours.
    registry.register(slot, bundle as readonly T[]);
  });
}

afterEach(() => {
  resetEditionState();
});

describe("hook types — what a slot accepts at compile time", () => {
  it("a hook may need less than the slot's input, never more", () => {
    const before: Before = {
      id: "needs-more",
      // @ts-expect-error — the slot hands over Input only; a hook cannot require more.
      check: async (input: Input & { readonly organizationId: string }) =>
        input.organizationId === "" ? { ok: false, code: "other_reason" } : { ok: true },
    };
    const after: After = {
      id: "needs-more",
      // @ts-expect-error — the slot hands over Input only; a hook cannot require more.
      run: async (input: Input & { readonly organizationId: string }) => {
        void input.organizationId;
      },
    };
    const needsLess: After = { id: "needs-less", run: async () => {} };
    void before;
    void after;
    void needsLess;
  });
});

describe("runBeforeWriteHooks — community never refuses", () => {
  it("an unregistered slot allows the write", async () => {
    const slot: ExtensionBundleSlot<Before> = declareExtensionSlot("test-before-community");
    await loadEdition({ env: {} });
    await expect(runBeforeWriteHooks(slot, INPUT)).resolves.toEqual({ ok: true });
  });

  it("a registered empty bundle allows the write", async () => {
    const slot: ExtensionBundleSlot<Before> = declareExtensionSlot("test-before-empty");
    await loadWith(slot, []);
    await expect(runBeforeWriteHooks(slot, INPUT)).resolves.toEqual({ ok: true });
  });
});

describe("runBeforeWriteHooks — registered hooks", () => {
  it("asks in registration order, one at a time, and allows when every hook allows", async () => {
    const slot: ExtensionBundleSlot<Before> = declareExtensionSlot("test-before-all-allow");
    const order: string[] = [];
    const hook = (id: string): Before => ({
      id,
      check: async (input) => {
        order.push(`${id}:start:${input.subjectId}`);
        await Promise.resolve();
        order.push(`${id}:end`);
        return { ok: true };
      },
    });
    await loadWith(slot, [hook("a"), hook("b")]);
    await expect(runBeforeWriteHooks(slot, INPUT)).resolves.toEqual({ ok: true });
    expect(order).toEqual(["a:start:subject-1", "a:end", "b:start:subject-1", "b:end"]);
  });

  it("returns the first refusal as the hook gave it and does not ask the rest", async () => {
    const slot: ExtensionBundleSlot<Before> = declareExtensionSlot("test-before-refusal");
    const refusal: WriteVerdict<Code> = { ok: false, code: "still_required" };
    const first: Before = { id: "first", check: vi.fn(async () => ({ ok: true }) as const) };
    const second: Before = { id: "second", check: vi.fn(async () => refusal) };
    const third: Before = {
      id: "third",
      check: vi.fn(async () => ({ ok: false, code: "other_reason" }) as const),
    };
    await loadWith(slot, [first, second, third]);

    await expect(runBeforeWriteHooks(slot, INPUT)).resolves.toBe(refusal);
    expect(first.check).toHaveBeenCalledExactlyOnceWith(INPUT);
    expect(second.check).toHaveBeenCalledExactlyOnceWith(INPUT);
    expect(third.check).not.toHaveBeenCalled();
  });
});

describe("runBeforeWriteHooks — a check that cannot be completed refuses the write", () => {
  it("rejects when a hook throws, naming the hook and keeping the cause", async () => {
    const slot: ExtensionBundleSlot<Before> = declareExtensionSlot("test-before-throws");
    const cause = new Error("policy read failed");
    const after: Before = { id: "after", check: vi.fn(async () => ({ ok: true }) as const) };
    await loadWith(slot, [
      {
        id: "broken",
        check: async () => {
          throw cause;
        },
      },
      after,
    ]);
    const outcome = runBeforeWriteHooks(slot, INPUT);
    await expect(outcome).rejects.toThrow(
      /Before-write hook "broken" of slot "test-before-throws" threw — the write is refused/,
    );
    await expect(outcome).rejects.toHaveProperty("cause", cause);
    expect(after.check).not.toHaveBeenCalled();
  });

  it.each([
    ["a check that is not a function", { id: "bad", check: "nope" }],
    ["a missing id", { check: async () => ({ ok: true }) }],
    ["an empty id", { id: "", check: async () => ({ ok: true }) }],
    ["a null entry", null],
  ])("rejects on %s before asking any hook", async (_label, malformed) => {
    const slot: ExtensionBundleSlot<Before> = declareExtensionSlot("test-before-malformed");
    const first: Before = { id: "first", check: vi.fn(async () => ({ ok: true }) as const) };
    await loadWith(slot, [first, malformed]);
    await expect(runBeforeWriteHooks(slot, INPUT)).rejects.toThrow(
      /Before-write slot "test-before-malformed" carries a malformed entry \(item 1\)/,
    );
    expect(first.check).not.toHaveBeenCalled();
  });

  it.each([
    ["undefined", undefined],
    ["a bare boolean", true],
    ["a refusal without a code", { ok: false }],
    ["a refusal with an empty code", { ok: false, code: "" }],
    ["a refusal whose code is not a string", { ok: false, code: 403 }],
    ["an object without ok", { code: "still_required" }],
    ["a truthy ok that is not true", { ok: "yes" }],
  ])("rejects when a hook answers %s", async (_label, answer) => {
    const slot: ExtensionBundleSlot<Before> = declareExtensionSlot("test-before-bad-answer");
    await loadWith(slot, [{ id: "odd", check: async () => answer }]);
    await expect(runBeforeWriteHooks(slot, INPUT)).rejects.toThrow(
      /Before-write hook "odd" of slot "test-before-bad-answer" answered with neither/,
    );
  });

  it("rejects on a hole in the array before asking any hook — a sparse bundle is not skipped", async () => {
    const slot: ExtensionBundleSlot<Before> = declareExtensionSlot("test-before-hole");
    const first: Before = { id: "first", check: vi.fn(async () => ({ ok: true }) as const) };
    const sparse: unknown[] = [first];
    sparse[2] = { id: "last", check: async () => ({ ok: true }) };
    await loadWith(slot, sparse);
    expect(1 in sparse).toBe(false);
    await expect(runBeforeWriteHooks(slot, INPUT)).rejects.toThrow(
      /Before-write slot "test-before-hole" carries a malformed entry \(item 1\)/,
    );
    expect(first.check).not.toHaveBeenCalled();
  });

  it("rejects on a registered value that is not an array, and before loadEdition()", async () => {
    const slot: ExtensionBundleSlot<Before> = declareExtensionSlot("test-before-not-array");
    await expect(runBeforeWriteHooks(slot, INPUT)).rejects.toThrow(/has not been initialized/);
    await loadWith(slot, { id: "lonely", check: async () => ({ ok: true }) });
    await expect(runBeforeWriteHooks(slot, INPUT)).rejects.toThrow(
      /"test-before-not-array" is read as a bundle but the registered value is not an array/,
    );
  });
});

describe("runAfterCommitHooks — nothing registered", () => {
  it("an unregistered slot resolves without calling onFailure", async () => {
    const slot: ExtensionBundleSlot<After> = declareExtensionSlot("test-after-community");
    await loadEdition({ env: {} });
    const onFailure = vi.fn();
    await expect(runAfterCommitHooks(slot, INPUT, onFailure)).resolves.toBeUndefined();
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("a registered empty bundle resolves without calling onFailure", async () => {
    const slot: ExtensionBundleSlot<After> = declareExtensionSlot("test-after-empty");
    await loadWith(slot, []);
    const onFailure = vi.fn();
    await expect(runAfterCommitHooks(slot, INPUT, onFailure)).resolves.toBeUndefined();
    expect(onFailure).not.toHaveBeenCalled();
  });
});

describe("runAfterCommitHooks — fail-soft, stated once", () => {
  it("runs in registration order, one at a time, with the same input", async () => {
    const slot: ExtensionBundleSlot<After> = declareExtensionSlot("test-after-order");
    const order: string[] = [];
    const hook = (id: string): After => ({
      id,
      run: async (input) => {
        order.push(`${id}:start:${input.subjectId}`);
        await Promise.resolve();
        order.push(`${id}:end`);
      },
    });
    await loadWith(slot, [hook("a"), hook("b")]);
    const onFailure = vi.fn();
    await runAfterCommitHooks(slot, INPUT, onFailure);
    expect(order).toEqual(["a:start:subject-1", "a:end", "b:start:subject-1", "b:end"]);
    expect(onFailure).not.toHaveBeenCalled();
  });

  it("a hook that throws is reported once and the others still run", async () => {
    const slot: ExtensionBundleSlot<After> = declareExtensionSlot("test-after-throws");
    const error = new Error("grant failed");
    const first: After = { id: "first", run: vi.fn(async () => {}) };
    const second: After = {
      id: "second",
      run: vi.fn(async () => {
        throw error;
      }),
    };
    const third: After = { id: "third", run: vi.fn(async () => {}) };
    await loadWith(slot, [first, second, third]);
    const failures: AfterCommitHookFailure[] = [];

    await expect(
      runAfterCommitHooks(slot, INPUT, (failure) => failures.push(failure)),
    ).resolves.toBeUndefined();
    expect(first.run).toHaveBeenCalledExactlyOnceWith(INPUT);
    expect(second.run).toHaveBeenCalledExactlyOnceWith(INPUT);
    expect(third.run).toHaveBeenCalledExactlyOnceWith(INPUT);
    expect(failures).toEqual([{ slotId: "test-after-throws", hookId: "second", error }]);
    expect(failures[0]?.error).toBe(error);
  });

  it("a hook that throws synchronously is reported the same way", async () => {
    const slot: ExtensionBundleSlot<After> = declareExtensionSlot("test-after-sync-throw");
    const error = new Error("sync");
    const last: After = { id: "last", run: vi.fn(async () => {}) };
    await loadWith(slot, [
      {
        id: "sync",
        run: () => {
          throw error;
        },
      },
      last,
    ]);
    const onFailure = vi.fn();
    await expect(runAfterCommitHooks(slot, INPUT, onFailure)).resolves.toBeUndefined();
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({
      slotId: "test-after-sync-throw",
      hookId: "sync",
      error,
    });
    expect(last.run).toHaveBeenCalledOnce();
  });

  it("an onFailure that throws is swallowed, and the remaining hooks still run", async () => {
    const slot: ExtensionBundleSlot<After> = declareExtensionSlot("test-after-reporter-throws");
    const last: After = { id: "last", run: vi.fn(async () => {}) };
    await loadWith(slot, [
      {
        id: "broken",
        run: async () => {
          throw new Error("hook");
        },
      },
      last,
    ]);
    const onFailure = vi.fn(() => {
      throw new Error("reporter is down");
    });
    await expect(runAfterCommitHooks(slot, INPUT, onFailure)).resolves.toBeUndefined();
    expect(onFailure).toHaveBeenCalledOnce();
    expect(last.run).toHaveBeenCalledExactlyOnceWith(INPUT);
  });

  it("a malformed entry is reported — by id when it has one, else null — and skipped", async () => {
    const slot: ExtensionBundleSlot<After> = declareExtensionSlot("test-after-malformed");
    const last: After = { id: "last", run: vi.fn(async () => {}) };
    await loadWith(slot, [{ id: "named", run: "not-a-function" }, { run: async () => {} }, last]);
    const failures: AfterCommitHookFailure[] = [];
    await expect(
      runAfterCommitHooks(slot, INPUT, (failure) => failures.push(failure)),
    ).resolves.toBeUndefined();
    expect(failures.map(({ slotId, hookId }) => ({ slotId, hookId }))).toEqual([
      { slotId: "test-after-malformed", hookId: "named" },
      { slotId: "test-after-malformed", hookId: null },
    ]);
    expect(String(failures[0]?.error)).toMatch(/malformed entry \(item 0\)/);
    expect(String(failures[1]?.error)).toMatch(/malformed entry \(item 1\)/);
    expect(last.run).toHaveBeenCalledExactlyOnceWith(INPUT);
  });

  it("a hole in the array is reported with hookId null and the hooks around it run", async () => {
    const slot: ExtensionBundleSlot<After> = declareExtensionSlot("test-after-hole");
    const first: After = { id: "first", run: vi.fn(async () => {}) };
    const last: After = { id: "last", run: vi.fn(async () => {}) };
    const sparse: unknown[] = [first];
    sparse[2] = last;
    await loadWith(slot, sparse);
    const failures: AfterCommitHookFailure[] = [];
    await expect(
      runAfterCommitHooks(slot, INPUT, (failure) => failures.push(failure)),
    ).resolves.toBeUndefined();
    expect(failures.map(({ slotId, hookId }) => ({ slotId, hookId }))).toEqual([
      { slotId: "test-after-hole", hookId: null },
    ]);
    expect(String(failures[0]?.error)).toMatch(/malformed entry \(item 1\)/);
    expect(first.run).toHaveBeenCalledExactlyOnceWith(INPUT);
    expect(last.run).toHaveBeenCalledExactlyOnceWith(INPUT);
  });

  it("an entry whose accessor throws is reported, and the hooks after it still run", async () => {
    const slot: ExtensionBundleSlot<After> = declareExtensionSlot("test-after-accessor");
    const error = new Error("accessor");
    const last: After = { id: "last", run: vi.fn(async () => {}) };
    const hostile = {
      get id(): string {
        throw error;
      },
      run: async () => {},
    };
    await loadWith(slot, [hostile, last]);
    const onFailure = vi.fn();
    await expect(runAfterCommitHooks(slot, INPUT, onFailure)).resolves.toBeUndefined();
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({
      slotId: "test-after-accessor",
      hookId: null,
      error,
    });
    expect(last.run).toHaveBeenCalledExactlyOnceWith(INPUT);
  });

  it("an array whose own element read throws is reported with hookId null, never thrown", async () => {
    const slot: ExtensionBundleSlot<After> = declareExtensionSlot("test-after-array-accessor");
    const error = new Error("element");
    const first: After = { id: "first", run: vi.fn(async () => {}) };
    const hostile: unknown[] = [first, undefined];
    Object.defineProperty(hostile, 1, {
      get: () => {
        throw error;
      },
    });
    await loadWith(slot, hostile);
    const onFailure = vi.fn();
    await expect(runAfterCommitHooks(slot, INPUT, onFailure)).resolves.toBeUndefined();
    expect(first.run).toHaveBeenCalledExactlyOnceWith(INPUT);
    expect(onFailure).toHaveBeenCalledExactlyOnceWith({
      slotId: "test-after-array-accessor",
      hookId: null,
      error,
    });
  });

  it("an async onFailure that rejects is swallowed — no unhandled rejection escapes", async () => {
    const slot: ExtensionBundleSlot<After> = declareExtensionSlot("test-after-async-reporter");
    const last: After = { id: "last", run: vi.fn(async () => {}) };
    await loadWith(slot, [
      {
        id: "broken",
        run: async () => {
          throw new Error("hook");
        },
      },
      last,
    ]);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      // A plain function, not vi.fn(): the spy would attach its own handlers to
      // the returned promise and hide exactly the rejection under test.
      let reported = 0;
      const onFailure = async (): Promise<void> => {
        reported += 1;
        throw new Error("async reporter is down");
      };
      await expect(runAfterCommitHooks(slot, INPUT, onFailure)).resolves.toBeUndefined();
      expect(reported).toBe(1);
      expect(last.run).toHaveBeenCalledExactlyOnceWith(INPUT);
      // Node reports an unhandled rejection only after the microtask queue drains.
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("the hook runs with itself as `this`, so a method-style implementation keeps working", async () => {
    const slot: ExtensionBundleSlot<After> = declareExtensionSlot("test-after-this");
    const seen: unknown[] = [];
    const hook = {
      id: "self",
      async run(this: unknown) {
        seen.push(this);
      },
    };
    await loadWith(slot, [hook]);
    await runAfterCommitHooks(slot, INPUT, vi.fn());
    expect(seen).toEqual([hook]);
    expect(seen[0]).toBe(hook);
  });

  it("a registered value that is not an array is reported with hookId null, never thrown", async () => {
    const slot: ExtensionBundleSlot<After> = declareExtensionSlot("test-after-not-array");
    await loadWith(slot, { id: "lonely", run: async () => {} });
    const failures: AfterCommitHookFailure[] = [];
    await expect(
      runAfterCommitHooks(slot, INPUT, (failure) => failures.push(failure)),
    ).resolves.toBeUndefined();
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({ slotId: "test-after-not-array", hookId: null });
    expect(String(failures[0]?.error)).toMatch(/the registered value is not an array/);
  });

  it("a call before loadEdition() is a hard error, not a hook failure", async () => {
    const slot: ExtensionBundleSlot<After> = declareExtensionSlot("test-after-unloaded");
    const onFailure = vi.fn();
    await expect(runAfterCommitHooks(slot, INPUT, onFailure)).rejects.toThrow(
      /has not been initialized/,
    );
    expect(onFailure).not.toHaveBeenCalled();
  });
});

describe("orgAuthBeforeProviderDeleteSlot — before an identity provider is deleted", () => {
  it("is the bundle slot `org-auth-before-provider-delete`, keyed by Symbol.for", () => {
    expect(orgAuthBeforeProviderDeleteSlot.id).toBe("org-auth-before-provider-delete");
    expect(orgAuthBeforeProviderDeleteSlot.key).toBe(
      Symbol.for("matchwire.edition.slot:org-auth-before-provider-delete"),
    );
  });

  it("hands a hook the organization and the provider row's id, and nothing more", async () => {
    const input: StaffSsoProviderDeleteInput = { organizationId: "org-1", id: "row-1" };
    const refuses: BeforeWriteHook<StaffSsoProviderDeleteInput> = {
      id: "refuses",
      check: async ({ id }) => (id === "row-1" ? { ok: false, code: "a_code" } : { ok: true }),
    };
    await refuses.check(input);
    const needsMore: BeforeWriteHook<StaffSsoProviderDeleteInput> = {
      id: "needs-more",
      // @ts-expect-error — the tab hands over the organization and the id only; a hook cannot require more.
      check: async (more: StaffSsoProviderDeleteInput & { readonly providerId: string }) =>
        more.providerId === "" ? { ok: false, code: "a_code" } : { ok: true },
    };
    void needsMore;
  });
});

describe("candidateAccountCloseBeforeSweepSlot", () => {
  it("shares the candidate close slot across copies of the package", () => {
    expect(candidateAccountCloseBeforeSweepSlot.id).toBe("candidate-account-close-before-sweep");
    expect(candidateAccountCloseBeforeSweepSlot.key).toBe(
      Symbol.for("matchwire.edition.slot:candidate-account-close-before-sweep"),
    );
  });

  it("requires only the person id and the open transaction", () => {
    const needsMore: BeforeWriteHook<CandidateAccountClose> = {
      id: "needs-more",
      // @ts-expect-error — a candidate close cannot supply a full erasure's subject token.
      check: async (input: CandidateAccountClose & { readonly subjectToken: string }) =>
        input.subjectToken ? { ok: true } : { ok: false, code: "missing_token" },
    };
    void needsMore;
  });
});

describe("personErasureBeforeSweepSlot — before a person is swept", () => {
  it("is the bundle slot `person-erasure-before-sweep`, keyed by Symbol.for", () => {
    expect(personErasureBeforeSweepSlot.id).toBe("person-erasure-before-sweep");
    expect(personErasureBeforeSweepSlot.key).toBe(
      Symbol.for("matchwire.edition.slot:person-erasure-before-sweep"),
    );
  });

  it("hands a hook the person's id, subject token and the erasure's transaction, and nothing more", async () => {
    const input: PersonErasure = { personId: "person-1", subjectToken: "subject-1", db: {} };
    const revokes: BeforeWriteHook<PersonErasure> = {
      id: "revokes",
      check: async ({ subjectToken }) =>
        subjectToken === "subject-1" ? { ok: true } : { ok: false, code: "a_code" },
    };
    await revokes.check(input);
    const needsMore: BeforeWriteHook<PersonErasure> = {
      id: "needs-more",
      // @ts-expect-error — the erasure hands over the id, the token and its transaction only; a hook cannot require more.
      check: async (more: PersonErasure & { readonly organizationId: string }) =>
        more.organizationId === "" ? { ok: false, code: "a_code" } : { ok: true },
    };
    void needsMore;
  });
});

describe("orgSignupAfterIssuanceSlot — after a self-serve signup issued its organization", () => {
  it("is the bundle slot `org-signup-after-issuance`, keyed by Symbol.for", () => {
    expect(orgSignupAfterIssuanceSlot.id).toBe("org-signup-after-issuance");
    expect(orgSignupAfterIssuanceSlot.key).toBe(
      Symbol.for("matchwire.edition.slot:org-signup-after-issuance"),
    );
  });

  it("hands a hook the issued organization's id, and nothing more", async () => {
    const input: OrgSignupIssuance = { organizationId: "org-1" };
    const seen: string[] = [];
    const reads: AfterCommitHook<OrgSignupIssuance> = {
      id: "reads",
      run: async ({ organizationId }) => {
        seen.push(organizationId);
      },
    };
    await reads.run(input);
    const needsMore: AfterCommitHook<OrgSignupIssuance> = {
      id: "needs-more",
      // @ts-expect-error — the issuance hands over the organization's id only; a hook cannot require the founder.
      run: async (more: OrgSignupIssuance & { readonly email: string }) => {
        void more.email;
      },
    };
    void needsMore;
  });
});

it("limits the job posting commit to the declared keys, even for optional fields", () => {
  expectTypeOf<keyof JobPostingCommit>().toEqualTypeOf<
    | "event"
    | "organizationId"
    | "jobId"
    | "personId"
    | "source"
    | "operation"
    | "writtenAt"
    | "jobPublication"
    | "organizationPublication"
    | "transactionId"
  >();
});

it("limits a first external listing to the published version and the writer", () => {
  expectTypeOf<keyof JobListingCommit>().toEqualTypeOf<
    "personId" | "organizationId" | "operation" | "source" | "jobId" | "publicVersion" | "writtenAt"
  >();
});

it("limits a candidate commit to its transitions and their evidence", () => {
  expectTypeOf<keyof CandidateProfileCommit>().toEqualTypeOf<
    | "personId"
    | "version"
    | "versionId"
    | "source"
    | "operation"
    | "writtenAt"
    | "materialAdded"
    | "onboardingCompleted"
    | "matchingReady"
  >();
});

it("limits MCP activity to the acting principal and the operation", () => {
  type Keys<T> = T extends unknown ? keyof T : never;
  expectTypeOf<Keys<McpActivity>>().toEqualTypeOf<
    | "event"
    | "realm"
    | "organizationId"
    | "membershipId"
    | "accountId"
    | "personId"
    | "occurredAt"
    | "operation"
    | "gpc"
  >();
});
it("limits each selection event to the pair, occurrence and written record", () => {
  type Hook = typeof selectionAfterCommitSlot extends ExtensionBundleSlot<infer H> ? H : never;
  type Pair = Readonly<
    Record<"organizationId" | "personId" | "occurredAt" | "occurrenceId", string>
  >;
  type Terms = Readonly<{ event: "terms_proposed"; agreementId: string; rearmed: boolean }>;
  type Continued = Readonly<{
    event: "interview_continued";
    candidacyId: string;
    slotId: string;
    previouslyContinued: boolean;
  }>;
  expectTypeOf<Parameters<Hook["run"]>[0]>().toEqualTypeOf<Pair & (Terms | Continued)>();
});

it("limits account notifications to the committed identity and operation", () => {
  type Keys<T> = T extends unknown ? keyof T : never;
  type Hook = typeof accountAfterCommitSlot extends ExtensionBundleSlot<infer T> ? T : never;
  type Preparation = Parameters<NonNullable<Hook["prepare"]>>[0];
  expectTypeOf<Keys<NonNullable<Preparation["signupStart"]>>>().toEqualTypeOf<
    "entry" | "realm" | "startedAt"
  >();
  expectTypeOf<keyof Parameters<NonNullable<Hook["applied"]>>[0]>().toEqualTypeOf<
    "requestId" | "appliedAt" | "operation"
  >();
  expectTypeOf<keyof Parameters<NonNullable<Hook["challenge"]>>[0]>().toEqualTypeOf<
    "realm" | "request" | "allow"
  >();
  expectTypeOf<Keys<AccountCommit>>().toEqualTypeOf<
    | "event"
    | "realm"
    | "operation"
    | "personId"
    | "accountId"
    | "membershipId"
    | "organizationId"
    | "requestId"
    | "appliedAt"
    | "writtenAt"
    | "session"
  >();
  expectTypeOf<
    Extract<Keys<Exclude<AccountCommit, { event: "login" | "candidate_created" }>>, "session">
  >().toEqualTypeOf<never>();
});

it("lets a subscriber reconcile Web and MCP identities once per organization without waiting for it", async () => {
  const pairs = new Set<string>();
  const received: string[] = [];
  const record = async (event: AnonymousProfileReturn) => {
    const id =
      "personId" in event ? event.personId : new Map([["token", "person"]]).get(event.personToken);
    received.push([event.channel, event.organizationId, id].join("/"));
    pairs.add([event.organizationId, id].join("/"));
    return new Promise<void>(() => {});
  };
  const web = {
    channel: "web",
    surface: "candidate-detail",
    organizationId: "one",
    personId: "person",
    occurredAt: new Date().toISOString(),
  } as const;
  await loadEdition({ env: {} });
  announceAnonymousProfileReturn(web);
  await loadWith(anonymousProfileReturnSlot, [{ id: "record", run: record }]);
  expect(pairs.size).toBe(0);
  announceAnonymousProfileReturn(web);
  announceAnonymousProfileReturn({
    channel: "mcp",
    surface: "match",
    personToken: "token",
    organizationId: "one",
    occurredAt: web.occurredAt,
  });
  announceAnonymousProfileReturn({ ...web, organizationId: "two" });
  expect(received).toEqual(["web/one/person", "mcp/one/person", "web/two/person"]);
  expect(pairs).toEqual(new Set(["one/person", "two/person"]));
});
