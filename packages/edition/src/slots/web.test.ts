import { afterEach, describe, expect, it, vi } from "vitest";
import { loadEdition } from "../loader";
import type { EditionRegistry } from "../registry";
import { loadInlineEdition, resetEditionState } from "../testing";
import { editionMetadataSlot } from "./metadata";
import { declareExtensionSlot, type ExtensionBundleSlot } from "./slot";
import {
  findRouteIntent,
  type OrgAuthIntentArgs,
  type OrgAuthIntentResult,
  orgAuthIntentSlot,
  type OrgMembersIntentArgs,
  type OrgMembersIntentResult,
  orgMembersIntentSlot,
  type OrgSigninIntentArgs,
  type OrgSigninIntentResult,
  orgSigninIntentSlot,
  type ReportIntentArgs,
  type ReportIntentResult,
  reportIntentSlot,
  type RouteIntent,
  type RouteIntentResult,
} from "./web";

interface Args {
  readonly formValue: string;
}
interface Result {
  readonly status: number;
  readonly echoed: string;
}
type Intent = RouteIntent<Args, Result>;

const METADATA = { name: "@matchwire/route-intent-test", version: "0.0.1" };
const CORE_INTENTS = ["save", "delete"] as const;

function declare(id: string): ExtensionBundleSlot<Intent> {
  return declareExtensionSlot(id);
}

async function loadWith(slot: ExtensionBundleSlot<Intent>, bundle: unknown): Promise<void> {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, METADATA);
    // A separately built module is a runtime boundary: its types are not ours.
    registry.register(slot, bundle as readonly Intent[]);
  });
}

function intent(name: string): Intent {
  return { intent: name, handle: async ({ formValue }) => ({ status: 200, echoed: formValue }) };
}

afterEach(() => {
  resetEditionState();
});

describe("findRouteIntent — nothing to add", () => {
  it("community (unregistered slot): every intent is unknown to the bundle", async () => {
    const slot = declare("test-intents-community");
    await loadEdition({ env: {} });
    expect(findRouteIntent(slot, "extra", CORE_INTENTS)).toBeUndefined();
    expect(findRouteIntent(slot, "save", CORE_INTENTS)).toBeUndefined();
  });

  it("a registered empty bundle answers undefined", async () => {
    const slot = declare("test-intents-empty");
    await loadWith(slot, []);
    expect(findRouteIntent(slot, "extra", CORE_INTENTS)).toBeUndefined();
  });

  it("an intent that is not a string answers undefined, whatever is registered", async () => {
    const slot = declare("test-intents-non-string");
    await loadWith(slot, [intent("extra")]);
    // FormData.get() gives null for a missing field and a File for an upload.
    for (const notAnIntent of [null, undefined, 0, {}, ["extra"]]) {
      expect(findRouteIntent(slot, notAnIntent, CORE_INTENTS)).toBeUndefined();
    }
  });

  it("an intent no entry names answers undefined", async () => {
    const slot = declare("test-intents-no-match");
    await loadWith(slot, [intent("extra")]);
    expect(findRouteIntent(slot, "other", CORE_INTENTS)).toBeUndefined();
    expect(findRouteIntent(slot, "", CORE_INTENTS)).toBeUndefined();
    // A core name is the route's own branch, not the bundle's.
    expect(findRouteIntent(slot, "save", CORE_INTENTS)).toBeUndefined();
  });
});

describe("findRouteIntent — a registered entry", () => {
  it("returns the entry itself, and its handler's result reaches the caller untouched", async () => {
    const slot = declare("test-intents-match");
    const result: Result = { status: 201, echoed: "as-returned" };
    const first = intent("first");
    const second: Intent = { intent: "second", handle: vi.fn(async () => result) };
    await loadWith(slot, [first, second]);

    const found = findRouteIntent(slot, "second", CORE_INTENTS);
    expect(found).toBe(second);
    await expect(found?.handle({ formValue: "v" })).resolves.toBe(result);
    expect(second.handle).toHaveBeenCalledExactlyOnceWith({ formValue: "v" });
    expect(findRouteIntent(slot, "first", CORE_INTENTS)).toBe(first);
  });
});

describe("RouteIntent — what a slot accepts at compile time", () => {
  it("a handler may need less than the slot hands over, never more", () => {
    const needsLess: Intent = { intent: "less", handle: async () => ({ status: 200, echoed: "" }) };
    const needsMore: Intent = {
      intent: "more",
      // @ts-expect-error — the slot hands over Args only; a handler cannot require more.
      handle: async (args: Args & { readonly organizationId: string }) => ({
        status: 200,
        echoed: args.organizationId,
      }),
    };
    void needsLess;
    void needsMore;
  });
});

describe("findRouteIntent — a bundle that cannot be honoured as registered", () => {
  it("throws on a name registered twice, even when another name is asked for", async () => {
    const slot = declare("test-intents-duplicate");
    await loadWith(slot, [intent("extra"), intent("other"), intent("extra")]);
    expect(() => findRouteIntent(slot, "other", CORE_INTENTS)).toThrow(
      /Route-intent slot "test-intents-duplicate" registers "extra" twice/,
    );
  });

  it("throws on a name the route handles itself", async () => {
    const slot = declare("test-intents-core-collision");
    await loadWith(slot, [intent("extra"), intent("delete")]);
    expect(() => findRouteIntent(slot, "extra", CORE_INTENTS)).toThrow(
      /Route-intent slot "test-intents-core-collision" registers "delete", which the route already handles itself/,
    );
    // Not only on a matching lookup: the shadowed entry is refused on every read.
    expect(() => findRouteIntent(slot, null, CORE_INTENTS)).toThrow(/registers "delete"/);
  });

  it.each([
    ["a handler that is not a function", { intent: "extra", handle: "not-a-function" }],
    ["a missing handler", { intent: "extra" }],
    ["an empty intent name", { intent: "", handle: async () => ({}) }],
    ["an intent name that is not a string", { intent: 7, handle: async () => ({}) }],
    ["a null entry", null],
    ["a bare string entry", "extra"],
    ["an undefined entry", undefined],
  ])("throws on %s", async (_label, malformed) => {
    const slot = declare("test-intents-malformed");
    await loadWith(slot, [intent("fine"), malformed]);
    expect(() => findRouteIntent(slot, "fine", CORE_INTENTS)).toThrow(
      /Route-intent slot "test-intents-malformed" carries a malformed entry \(item 1\)/,
    );
  });

  it("throws on a hole in the array — a sparse bundle is not skipped", async () => {
    const slot = declare("test-intents-hole");
    const sparse: unknown[] = [intent("fine")];
    sparse[2] = intent("last");
    await loadWith(slot, sparse);
    expect(1 in sparse).toBe(false);
    expect(() => findRouteIntent(slot, "fine", CORE_INTENTS)).toThrow(
      /Route-intent slot "test-intents-hole" carries a malformed entry \(item 1\)/,
    );
  });

  it("throws on a registered value that is not an array, and before loadEdition()", async () => {
    const slot = declare("test-intents-not-array");
    expect(() => findRouteIntent(slot, "extra", CORE_INTENTS)).toThrow(/has not been initialized/);
    await loadWith(slot, intent("extra"));
    expect(() => findRouteIntent(slot, "extra", CORE_INTENTS)).toThrow(
      /"test-intents-not-array" is read as a bundle but the registered value is not an array/,
    );
  });
});

describe("orgAuthIntentSlot — the authentication tab's added intents", () => {
  it("is the bundle slot `org-auth-intents`, keyed by Symbol.for", () => {
    expect(orgAuthIntentSlot.id).toBe("org-auth-intents");
    expect(orgAuthIntentSlot.key).toBe(Symbol.for("matchwire.edition.slot:org-auth-intents"));
  });

  it("hands an entry the request, the form, the organization and the translator, and takes the action's two shapes back", async () => {
    const t = (key: string): string => key;
    const args: OrgAuthIntentArgs = {
      request: new Request("https://example.test/org/auth"),
      formData: new FormData(),
      organizationId: "org-1",
      t,
    };
    const refuses: RouteIntent<OrgAuthIntentArgs, OrgAuthIntentResult> = {
      intent: "refuses",
      handle: async ({ t: translate }) => ({ error: translate("ns:refused") }),
    };
    const completes: RouteIntent<OrgAuthIntentArgs, OrgAuthIntentResult> = {
      intent: "completes",
      handle: async () => ({ ok: true, intent: "completes" }),
    };
    await refuses.handle(args);
    await completes.handle(args);
    const needsMore: RouteIntent<OrgAuthIntentArgs, OrgAuthIntentResult> = {
      intent: "more",
      // @ts-expect-error — the tab hands over OrgAuthIntentArgs only; an entry cannot require more.
      handle: async (more: OrgAuthIntentArgs & { readonly locale: string }) => ({
        ok: true,
        intent: more.locale,
      }),
    };
    const answersElse: RouteIntent<OrgAuthIntentArgs, OrgAuthIntentResult> = {
      intent: "else",
      // @ts-expect-error — the answer is a refusal or a completion, never a status code.
      handle: async () => ({ status: 204 }),
    };
    void needsMore;
    void answersElse;
  });

  it("a completion may carry further fields under the module's own names, and never `error`", async () => {
    const carries: RouteIntent<OrgAuthIntentArgs, OrgAuthIntentResult> = {
      intent: "carries",
      handle: async () => ({ ok: true, intent: "carries", secret: "shown-once", count: 2 }),
    };
    const result = await carries.handle({
      request: new Request("https://example.test/org/auth"),
      formData: new FormData(),
      organizationId: "org-1",
      t: (key) => key,
    });
    void result;
    // The route decides 400 by `"error" in result`, so a completion cannot hold the key.
    const refusesAndCompletes: RouteIntent<OrgAuthIntentArgs, OrgAuthIntentResult> = {
      intent: "both",
      // @ts-expect-error — a completion carrying `error` would be read as a refusal.
      handle: async () => ({ ok: true, intent: "both", error: "ns:refused" }),
    };
    void refusesAndCompletes;
  });
});

/** Whether two types are the same, as a type: `true` or `false`, so an assignment pins the answer. */
type IsSame<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

describe("reportIntentSlot — the employer report's added intents", () => {
  it("is the bundle slot `report-intents`, keyed by Symbol.for, and not the authentication tab's", () => {
    expect(reportIntentSlot.id).toBe("report-intents");
    expect(reportIntentSlot.key).toBe(Symbol.for("matchwire.edition.slot:report-intents"));
    expect(reportIntentSlot.key).not.toBe(orgAuthIntentSlot.key);
  });

  it("hands an entry the request, the form, the organization, the viewer and the translator, and takes the two shapes back", async () => {
    const t = (key: string): string => key;
    const args: ReportIntentArgs = {
      request: new Request("https://example.test/report"),
      formData: new FormData(),
      organizationId: "org-1",
      personId: "person-1",
      t,
    };
    const refuses: RouteIntent<ReportIntentArgs, ReportIntentResult> = {
      intent: "refuses",
      handle: async ({ t: translate }) => ({ error: translate("ns:refused") }),
    };
    const completes: RouteIntent<ReportIntentArgs, ReportIntentResult> = {
      intent: "completes",
      handle: async ({ personId }) => ({ ok: true, intent: "completes", viewer: personId }),
    };
    await refuses.handle(args);
    await completes.handle(args);
    const needsMore: RouteIntent<ReportIntentArgs, ReportIntentResult> = {
      intent: "more",
      // @ts-expect-error — the report hands over ReportIntentArgs only; an entry cannot require more.
      handle: async (more: ReportIntentArgs & { readonly locale: string }) => ({
        ok: true,
        intent: more.locale,
      }),
    };
    const answersElse: RouteIntent<ReportIntentArgs, ReportIntentResult> = {
      intent: "else",
      // @ts-expect-error — the answer is a refusal or a completion, never a status code.
      handle: async () => ({ status: 204 }),
    };
    void needsMore;
    void answersElse;
  });

  it("answers the one shape the report's and the authentication tab's slots answer: ReportIntentResult and OrgAuthIntentResult are RouteIntentResult", () => {
    const report: IsSame<ReportIntentResult, RouteIntentResult> = true;
    const orgAuth: IsSame<OrgAuthIntentResult, RouteIntentResult> = true;
    // Not vacuous: the same question about a different shape answers no.
    const other: IsSame<RouteIntentResult, { readonly status: number }> = false;
    void report;
    void orgAuth;
    void other;
    const refusesAndCompletes: RouteIntent<ReportIntentArgs, ReportIntentResult> = {
      intent: "both",
      // @ts-expect-error — a completion carrying `error` would be read as a refusal.
      handle: async () => ({ ok: true, intent: "both", error: "ns:refused" }),
    };
    void refusesAndCompletes;
  });
});

describe("orgMembersIntentSlot — the members tab's added intents", () => {
  it("is the bundle slot `org-members-intents`, keyed by Symbol.for, and not the authentication tab's", () => {
    expect(orgMembersIntentSlot.id).toBe("org-members-intents");
    expect(orgMembersIntentSlot.key).toBe(Symbol.for("matchwire.edition.slot:org-members-intents"));
    expect(orgMembersIntentSlot.key).not.toBe(orgAuthIntentSlot.key);
  });

  it("hands an entry the request, the form, the organization and the translator, and takes back the shared refusal or a completion that carries the sentence the page says", async () => {
    const args: OrgMembersIntentArgs = {
      request: new Request("https://example.test/org/members"),
      formData: new FormData(),
      organizationId: "org-1",
      t: (key: string): string => key,
    };
    expect(Object.keys(args).sort()).toEqual(["formData", "organizationId", "request", "t"]);
    const refuses: RouteIntent<OrgMembersIntentArgs, OrgMembersIntentResult> = {
      intent: "refuses",
      handle: async ({ t: translate }) => ({ error: translate("ns:refused") }),
    };
    const completes: RouteIntent<OrgMembersIntentArgs, OrgMembersIntentResult> = {
      intent: "completes",
      handle: async ({ t: translate }) => ({
        ok: true,
        intent: "completes",
        note: translate("ns:done"),
      }),
    };
    expect(await refuses.handle(args)).toStrictEqual({ error: "ns:refused" });
    expect(await completes.handle(args)).toStrictEqual({
      ok: true,
      intent: "completes",
      note: "ns:done",
    });
    const refusal: IsSame<
      Extract<OrgMembersIntentResult, { readonly error: string }>,
      Extract<RouteIntentResult, { readonly error: string }>
    > = true;
    void refusal;
    const silent: RouteIntent<OrgMembersIntentArgs, OrgMembersIntentResult> = {
      intent: "silent",
      // @ts-expect-error — a completion without `note` would complete with no toast: the menu that sent it is closed.
      handle: async () => ({ ok: true, intent: "silent" }),
    };
    void silent;
  });
});

describe("orgSigninIntentSlot — the staff sign-in screen's added intents", () => {
  it("is the bundle slot `org-signin-intents`, keyed by Symbol.for, and neither of the other two", () => {
    expect(orgSigninIntentSlot.id).toBe("org-signin-intents");
    expect(orgSigninIntentSlot.key).toBe(Symbol.for("matchwire.edition.slot:org-signin-intents"));
    expect(orgSigninIntentSlot.key).not.toBe(orgAuthIntentSlot.key);
    expect(orgSigninIntentSlot.key).not.toBe(reportIntentSlot.key);
  });

  it("hands an entry the request, the form, the validated address and the translator — no organization — and takes the screen's two step values back", async () => {
    const t = (key: string): string => key;
    const args: OrgSigninIntentArgs = {
      request: new Request("https://example.test/org/signin"),
      formData: new FormData(),
      email: "admin@corp.example",
      t,
    };
    const stays: RouteIntent<OrgSigninIntentArgs, OrgSigninIntentResult> = {
      intent: "stays",
      handle: async ({ t: translate }) => ({ step: "identify", error: translate("ns:refused") }),
    };
    const goesOn: RouteIntent<OrgSigninIntentArgs, OrgSigninIntentResult> = {
      intent: "goes-on",
      handle: async ({ email }) => ({ step: "password", email }),
    };
    await stays.handle(args);
    await goesOn.handle(args);
    const needsMore: RouteIntent<OrgSigninIntentArgs, OrgSigninIntentResult> = {
      intent: "more",
      // @ts-expect-error — the screen hands over OrgSigninIntentArgs only; an entry cannot require an organization.
      handle: async (more: OrgSigninIntentArgs & { readonly organizationId: string }) => ({
        step: "password",
        email: more.organizationId,
      }),
    };
    const answersCompletion: RouteIntent<OrgSigninIntentArgs, OrgSigninIntentResult> = {
      intent: "completes",
      // @ts-expect-error — the answer is a step value of this screen, never the other slots' completion shape.
      handle: async () => ({ ok: true, intent: "completes" }),
    };
    const answersTotp: RouteIntent<OrgSigninIntentArgs, OrgSigninIntentResult> = {
      intent: "totp",
      // @ts-expect-error — the two-factor step is the screen's own, never an entry's answer.
      handle: async () => ({ step: "totp" }),
    };
    void needsMore;
    void answersCompletion;
    void answersTotp;
  });

  it("answers the screen's step values, not RouteIntentResult", () => {
    const differs: IsSame<OrgSigninIntentResult, RouteIntentResult> = false;
    void differs;
  });

  it("a registered entry is found, and the bundle refuses a name the screen handles itself", async () => {
    const entry: RouteIntent<OrgSigninIntentArgs, OrgSigninIntentResult> = {
      intent: "test-ee-intent",
      handle: async ({ email }) => ({ step: "password", email }),
    };
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, METADATA);
      registry.register(orgSigninIntentSlot, [entry]);
    });
    expect(findRouteIntent(orgSigninIntentSlot, "test-ee-intent", ["identify"])).toBe(entry);
    expect(() => findRouteIntent(orgSigninIntentSlot, "other", ["test-ee-intent"])).toThrow(
      /registers "test-ee-intent", which the route already handles itself/,
    );
  });
});
