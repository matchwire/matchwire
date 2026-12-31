import { describe, expect, it } from "vitest";
import {
  candidateDetailPausedPoint,
  declareWebFragmentPoint,
  declareWebTextPoint,
  decisionsMatchedPausedPoint,
  homeMatchedPausedPoint,
  homeStatusStripPoint,
  jobRoomJobRefusedPoint,
  jobRoomMatchesPausedPoint,
  listDetailPanelPausedPoint,
  type MessageThreadSlotsAsideData,
  type MessageThreadSlotsAsideLoadArgs,
  messageThreadSlotsAsidePoint,
  type OrgAuthPoliciesData,
  type OrgAuthPoliciesLoadArgs,
  type OrgAuthPoliciesProps,
  orgAuthPoliciesPoint,
  type OrgAuthProvisioningData,
  type OrgAuthProvisioningLoadArgs,
  type OrgAuthProvisioningProps,
  orgAuthProvisioningPoint,
  type OrgAuthRefusalTextArgs,
  orgAuthRefusalTextPoint,
  type OrgMembersRowMenuData,
  type OrgMembersRowMenuLoadArgs,
  type OrgMembersRowMenuProps,
  orgMembersRowMenuPoint,
  type OrgSigninIdentifyRecoveryProps,
  orgSigninIdentifyRecoveryPoint,
  type OrgSigninPasskeyRefusalProps,
  orgSigninPasskeyRefusalPoint,
  type OrgSigninRefusalTextArgs,
  orgSigninRefusalTextPoint,
  orgSigninSsoErrorHintPoint,
  type OrgSigninSsoStartRefusalTextArgs,
  orgSigninSsoStartRefusalTextPoint,
  type PausedNoteProps,
  proposalRefusalTextPoint,
  onboardingStepsPoint,
  publicEntryPoint,
  publicJobReturnPoint,
  authEntryPoint,
  documentEndPoint,
  policyLinksEndPoint,
  accountMenuLinksPoint,
  type ReportMarketAsideData,
  type ReportMarketAsideLoadArgs,
  type ReportMarketAsideProps,
  reportMarketAsidePoint,
  type ReportsMarketAsideData,
  type ReportsMarketAsideLoadArgs,
  type ReportsMarketAsideProps,
  reportsMarketAsidePoint,
  settingsAiKeysPoint,
  styleguideSectionsPoint,
  WEB_FRAGMENT_POINT_ID_FORM,
  type WebFragmentLoad,
  type WebFragmentPointDeclaration,
  type WebFragmentProps,
  type WebFragmentText,
  webFragmentPoints,
} from "./web-fragments";

/** Whether a type is `never`: `true` or `false` as a type, so an assignment pins the answer. */
type IsNever<T> = [T] extends [never] ? true : false;

/** A value shaped like a point: what the walk below picks out of the module's exports. */
function isPoint(value: unknown): value is WebFragmentPointDeclaration {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    ((value as { kind?: unknown }).kind === "fragment" ||
      (value as { kind?: unknown }).kind === "text") &&
    typeof (value as { load?: unknown }).load === "boolean"
  );
}

describe("declareWebFragmentPoint", () => {
  it("answers a point that does not load, holding its id, its kind and that fact alone", () => {
    expect(declareWebFragmentPoint("a.b")).toStrictEqual({
      id: "a.b",
      kind: "fragment",
      load: false,
    });
  });

  it("answers a point that loads when told so, holding the same three keys", () => {
    const point = declareWebFragmentPoint<Record<never, never>, { seed: number }, number>("a.b", {
      load: true,
    });
    expect(point).toStrictEqual({ id: "a.b", kind: "fragment", load: true });
  });

  it("returns a new plain object on every call", () => {
    const one = declareWebFragmentPoint("a.b");
    expect(one).not.toBe(declareWebFragmentPoint("a.b"));
    expect(Object.getPrototypeOf(one)).toBe(Object.prototype);
  });

  it.each(["", "a", "A.b", "a..b", "a.b.", ".a.b", "a.1b", "a b.c", "a/b"])(
    "checks nothing itself: the malformed id %j is declared without a throw",
    (id) => {
      // Not vacuous: the form the walk holds ids to does refuse this one.
      expect(WEB_FRAGMENT_POINT_ID_FORM.test(id)).toBe(false);
      expect(declareWebFragmentPoint(id).id).toBe(id);
    },
  );
});

describe("declareWebTextPoint", () => {
  it("answers a point of the text kind, which never loads, holding the same three keys", () => {
    expect(declareWebTextPoint<{ code: string }>("a.b")).toStrictEqual({
      id: "a.b",
      kind: "text",
      load: false,
    });
  });

  it("returns a new plain object on every call, and checks nothing itself", () => {
    const one = declareWebTextPoint("a.b");
    expect(one).not.toBe(declareWebTextPoint("a.b"));
    expect(Object.getPrototypeOf(one)).toBe(Object.prototype);
    expect(declareWebTextPoint("Not A Point").id).toBe("Not A Point");
  });
});

describe("the form of a point's id", () => {
  it.each(["a.b", "styleguide.sections", "job-room.matches-2", "a1.b2.c3"])("takes %j", (id) => {
    expect(WEB_FRAGMENT_POINT_ID_FORM.test(id)).toBe(true);
  });
});

describe("webFragmentPoints", () => {
  it("is exactly the points this file exports", async () => {
    const module: Record<string, unknown> = await import("./web-fragments");
    const exported = Object.values(module).filter(isPoint);
    expect(new Set(webFragmentPoints)).toEqual(new Set(exported));
    expect(webFragmentPoints).toHaveLength(exported.length);
    // Not vacuous: the walk does recognise a point.
    expect(isPoint(declareWebFragmentPoint("a.b"))).toBe(true);
    expect(isPoint(declareWebFragmentPoint("a.b", { load: true }))).toBe(true);
    expect(isPoint(declareWebTextPoint("a.b"))).toBe(true);
  });

  it("holds no id twice, and every id in the form", () => {
    const ids = webFragmentPoints.map((point) => point.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => !WEB_FRAGMENT_POINT_ID_FORM.test(id))).toEqual([]);
  });

  it("lists every declared point in order", () => {
    expect(webFragmentPoints).toStrictEqual([
      styleguideSectionsPoint,
      proposalRefusalTextPoint,
      orgSigninRefusalTextPoint,
      homeMatchedPausedPoint,
      decisionsMatchedPausedPoint,
      candidateDetailPausedPoint,
      listDetailPanelPausedPoint,
      jobRoomMatchesPausedPoint,
      jobRoomJobRefusedPoint,
      orgAuthPoliciesPoint,
      orgAuthRefusalTextPoint,
      orgAuthProvisioningPoint,
      orgMembersRowMenuPoint,
      messageThreadSlotsAsidePoint,
      reportMarketAsidePoint,
      reportsMarketAsidePoint,
      settingsAiKeysPoint,
      orgSigninIdentifyRecoveryPoint,
      orgSigninSsoErrorHintPoint,
      orgSigninPasskeyRefusalPoint,
      orgSigninSsoStartRefusalTextPoint,
      homeStatusStripPoint,
      publicEntryPoint,
      publicJobReturnPoint,
      authEntryPoint,
      onboardingStepsPoint,
      documentEndPoint,
      policyLinksEndPoint,
      accountMenuLinksPoint,
    ]);
    expect(onboardingStepsPoint).toStrictEqual({
      id: "onboarding.steps",
      kind: "fragment",
      load: false,
    });
    expect(publicEntryPoint).toStrictEqual({ id: "public.entry", kind: "fragment", load: false });
    expect(settingsAiKeysPoint).toStrictEqual({
      id: "settings-ai.keys",
      kind: "fragment",
      load: true,
    });
    expect(styleguideSectionsPoint).toStrictEqual({
      id: "styleguide.sections",
      kind: "fragment",
      load: false,
    });
    expect(proposalRefusalTextPoint).toStrictEqual({
      id: "proposal.refusal",
      kind: "text",
      load: false,
    });
    expect(orgSigninRefusalTextPoint).toStrictEqual({
      id: "org-signin.refusal",
      kind: "text",
      load: false,
    });
  });

  it("the five paused places: each a fragment point that does not load, named by its screen and place", () => {
    const paused: Record<string, WebFragmentPointDeclaration> = {
      "home.matched-paused": homeMatchedPausedPoint,
      "decisions.matched-paused": decisionsMatchedPausedPoint,
      "candidate-detail.paused": candidateDetailPausedPoint,
      "list-detail-panel.paused": listDetailPanelPausedPoint,
      "job-room.matches-paused": jobRoomMatchesPausedPoint,
    };
    for (const [id, point] of Object.entries(paused)) {
      expect(point).toStrictEqual({ id, kind: "fragment", load: false });
    }
    // The page hands each one the place's name and nothing else.
    const props: WebFragmentProps<typeof homeMatchedPausedPoint> = {
      testId: "home-matched-paused",
    };
    const declared: PausedNoteProps = props;
    expect(declared).toStrictEqual({ testId: "home-matched-paused" });
    const same: IsNever<
      Exclude<WebFragmentProps<typeof jobRoomMatchesPausedPoint>, { readonly testId: string }>
    > = true;
    expect(same).toBe(true);
    // @ts-expect-error — a fragment at a paused point is handed no data.
    const withData: WebFragmentProps<typeof candidateDetailPausedPoint> = { testId: "x", data: 1 };
    expect(withData).toBeDefined();
  });

  it("the job room's refused band: a fragment point that does not load, handed the place's name like the paused ones", () => {
    expect(jobRoomJobRefusedPoint).toStrictEqual({
      id: "job-room.job-refused",
      kind: "fragment",
      load: false,
    });
    const same: IsNever<
      Exclude<WebFragmentProps<typeof jobRoomJobRefusedPoint>, { readonly testId: string }>
    > = true;
    expect(same).toBe(true);
    const props: WebFragmentProps<typeof jobRoomJobRefusedPoint> = {
      testId: "room-matches-job-refused",
    };
    const declared: PausedNoteProps = props;
    expect(declared).toStrictEqual({ testId: "room-matches-job-refused" });
  });

  it("the proposal's refusal point hands its function the reason word and the translator, and takes a sentence or null back", () => {
    const t = (key: string, values?: Readonly<Record<string, string | number>>): string =>
      `${key}(${values?.reason ?? ""})`;
    const text: WebFragmentText<typeof proposalRefusalTextPoint> = ({ reason, t: translate }) =>
      reason === "known" ? translate("ns:refusal.known", { reason }) : null;
    void text({ reason: "known", t });
    void text({ reason: "other", t });
    const counts = (args: { reason: string; t: typeof t }): number => args.reason.length;
    // @ts-expect-error — the answer is a sentence or null, never a number.
    const counted: WebFragmentText<typeof proposalRefusalTextPoint> = counts;
    void counted;
  });

  it("the staff sign-in's refusal point hands its function the relayed code and the translator, and takes a sentence or null back", () => {
    const t = (key: string, values?: Readonly<Record<string, string | number>>): string =>
      `${key}(${values?.code ?? ""})`;
    const text: WebFragmentText<typeof orgSigninRefusalTextPoint> = ({ code, t: translate }) =>
      code === "known" ? translate("ns:refusal.known", { code }) : null;
    void text({ code: "known", t });
    void text({ code: "other", t });
    const declared: OrgSigninRefusalTextArgs = { code: "known", t };
    void declared;
    const counts = (args: { code: string; t: typeof t }): number => args.code.length;
    // @ts-expect-error — the answer is a sentence or null, never a number.
    const counted: WebFragmentText<typeof orgSigninRefusalTextPoint> = counts;
    void counted;
  });
});

describe("the staff sign-in screen's four points", () => {
  it("the identify step's recovery place: a fragment point that does not load, handed whether the screen is submitting and nothing else", () => {
    expect(orgSigninIdentifyRecoveryPoint).toStrictEqual({
      id: "org-signin.identify-recovery",
      kind: "fragment",
      load: false,
    });
    const props: WebFragmentProps<typeof orgSigninIdentifyRecoveryPoint> = { busy: true };
    const declared: OrgSigninIdentifyRecoveryProps = props;
    expect(Object.keys(declared)).toEqual(["busy"]);
    const same: IsNever<
      Exclude<WebFragmentProps<typeof orgSigninIdentifyRecoveryPoint>, { readonly busy: boolean }>
    > = true;
    expect(same).toBe(true);
    const withData: WebFragmentProps<typeof orgSigninIdentifyRecoveryPoint> = {
      busy: false,
      // @ts-expect-error — a fragment there is handed no data.
      data: 1,
    };
    expect(withData).toBeDefined();
  });

  it("the single sign-on failure band's place: a fragment point that does not load, handed nothing", () => {
    expect(orgSigninSsoErrorHintPoint).toStrictEqual({
      id: "org-signin.sso-error-hint",
      kind: "fragment",
      load: false,
    });
    const props: WebFragmentProps<typeof orgSigninSsoErrorHintPoint> = {};
    void props;
  });

  it("the passkey failure band's place: a fragment point that does not load, handed the failure's code verbatim", () => {
    expect(orgSigninPasskeyRefusalPoint).toStrictEqual({
      id: "org-signin.passkey-refusal",
      kind: "fragment",
      load: false,
    });
    const props: WebFragmentProps<typeof orgSigninPasskeyRefusalPoint> = { code: "a_code" };
    const declared: OrgSigninPasskeyRefusalProps = props;
    expect(Object.keys(declared)).toEqual(["code"]);
    const same: IsNever<
      Exclude<WebFragmentProps<typeof orgSigninPasskeyRefusalPoint>, { readonly code: string }>
    > = true;
    expect(same).toBe(true);
  });

  it("the start refusal: a text point handed the gate's relayed code and the translator, answering a sentence or null at once", () => {
    expect(orgSigninSsoStartRefusalTextPoint).toStrictEqual({
      id: "org-signin.sso-start-refusal",
      kind: "text",
      load: false,
    });
    const t = (key: string, values?: Readonly<Record<string, string | number>>): string =>
      `${key}(${values?.code ?? ""})`;
    const text: WebFragmentText<typeof orgSigninSsoStartRefusalTextPoint> = ({
      code,
      t: translate,
    }) => (code === "known" ? translate("ns:refusal.known", { code }) : null);
    expect(text({ code: "known", t })).toBe("ns:refusal.known(known)");
    expect(text({ code: "other", t })).toBeNull();
    const declared: OrgSigninSsoStartRefusalTextArgs = { code: "known", t };
    expect(Object.keys(declared).sort()).toEqual(["code", "t"]);
    // The same arguments as the issuance refusal's point — and a different point, because a different sentence.
    const shared: OrgSigninRefusalTextArgs = declared;
    expect(shared).toBe(declared);
    expect(orgSigninSsoStartRefusalTextPoint.id).not.toBe(orgSigninRefusalTextPoint.id);
    const promises = async (): Promise<string> => "A sentence.";
    // @ts-expect-error — the sentence is answered at once, not promised.
    const promised: WebFragmentText<typeof orgSigninSsoStartRefusalTextPoint> = promises;
    expect(promised).toBe(promises);
  });
});

describe("the end of every document", () => {
  it("is a fragment point that does not load, handed nothing", () => {
    expect(documentEndPoint).toStrictEqual({ id: "document.end", kind: "fragment", load: false });
    const props: WebFragmentProps<typeof documentEndPoint> = {};
    void props;
  });
});

describe("the two places for a link of a module's own", () => {
  it("are fragment points that do not load, handed nothing", () => {
    expect(policyLinksEndPoint).toStrictEqual({
      id: "policy-links.end",
      kind: "fragment",
      load: false,
    });
    expect(accountMenuLinksPoint).toStrictEqual({
      id: "account-menu.links",
      kind: "fragment",
      load: false,
    });
    const handedNothing: IsNever<
      | keyof WebFragmentProps<typeof policyLinksEndPoint>
      | keyof WebFragmentProps<typeof accountMenuLinksPoint>
    > = true;
    void handedNothing;
  });
});

describe("the authentication tab's three points", () => {
  it("the policies card: the one point that loads, handed the page's submission path and the organization", async () => {
    expect(orgAuthPoliciesPoint).toStrictEqual({
      id: "org-auth.policies",
      kind: "fragment",
      load: true,
    });
    const load: WebFragmentLoad<typeof orgAuthPoliciesPoint> = async ({ organizationId }) =>
      organizationId === "org-1" ? { sso: true } : null;
    expect(await load({ organizationId: "org-1" })).toStrictEqual({ sso: true });
    expect(await load({ organizationId: "org-2" })).toBeNull();
    const loadArgs: OrgAuthPoliciesLoadArgs = { organizationId: "org-1" };
    expect(Object.keys(loadArgs)).toEqual(["organizationId"]);
    const data: OrgAuthPoliciesData = { sso: false };
    const typed: Parameters<WebFragmentLoad<typeof orgAuthPoliciesPoint>>[0] = loadArgs;
    expect(typed).toBe(loadArgs);
    const counts = (): { sso: number } => ({ sso: 1 });
    // @ts-expect-error — the data is a boolean per switch, never a number.
    const refusedData: WebFragmentLoad<typeof orgAuthPoliciesPoint> = counts;
    expect(refusedData).toBe(counts);

    const submit = (formData: FormData): boolean => formData.has("intent");
    const props: WebFragmentProps<typeof orgAuthPoliciesPoint> = {
      busy: false,
      submit,
      saved: undefined,
      data,
    };
    const declared: OrgAuthPoliciesProps = props;
    expect(Object.keys(declared).sort()).toEqual(["busy", "data", "saved", "submit"]);
    const component = (received: WebFragmentProps<typeof orgAuthPoliciesPoint>): boolean =>
      received.data.sso === true && !received.busy;
    expect(component({ ...props, data: { sso: true } })).toBe(true);
  });

  it("the provisioning card: a second point that loads, handed the same submission path, and the organization with the page's origin", async () => {
    expect(orgAuthProvisioningPoint).toStrictEqual({
      id: "org-auth.provisioning",
      kind: "fragment",
      load: true,
    });
    const load: WebFragmentLoad<typeof orgAuthProvisioningPoint> = async ({
      organizationId,
      origin,
    }) => (organizationId === "org-1" ? { base: `${origin}/x`, rows: [] } : null);
    expect(await load({ organizationId: "org-1", origin: "https://app.example" })).toStrictEqual({
      base: "https://app.example/x",
      rows: [],
    });
    expect(await load({ organizationId: "org-2", origin: "https://app.example" })).toBeNull();
    const loadArgs: OrgAuthProvisioningLoadArgs = {
      organizationId: "org-1",
      origin: "https://app.example",
    };
    expect(Object.keys(loadArgs).sort()).toEqual(["organizationId", "origin"]);
    const answersText = (): string => "not an object";
    // @ts-expect-error — the data is the module's own JSON object, never a bare string.
    const refusedData: WebFragmentLoad<typeof orgAuthProvisioningPoint> = answersText;
    expect(refusedData).toBe(answersText);

    // The same submission path as the policies card: one page, one path, two cards.
    const submit = (formData: FormData): boolean => formData.has("intent");
    const data: OrgAuthProvisioningData = { base: "https://app.example/x" };
    const props: WebFragmentProps<typeof orgAuthProvisioningPoint> = {
      busy: false,
      submit,
      saved: { ok: true, intent: "x" },
      data,
    };
    const declared: OrgAuthProvisioningProps = props;
    const shared: OrgAuthPoliciesProps = declared;
    expect(Object.keys(shared).sort()).toEqual(["busy", "data", "saved", "submit"]);
  });

  it("the deletion refusal: a text point handed the relayed code and the translator, answering a sentence or null", () => {
    expect(orgAuthRefusalTextPoint).toStrictEqual({
      id: "org-auth.refusal",
      kind: "text",
      load: false,
    });
    const t = (key: string, values?: Readonly<Record<string, string | number>>): string =>
      `${key}(${values?.code ?? ""})`;
    const text: WebFragmentText<typeof orgAuthRefusalTextPoint> = ({ code, t: translate }) =>
      code === "known" ? translate("ns:refusal.known", { code }) : null;
    expect(text({ code: "known", t })).toBe("ns:refusal.known(known)");
    expect(text({ code: "other", t })).toBeNull();
    const declared: OrgAuthRefusalTextArgs = { code: "known", t };
    expect(Object.keys(declared).sort()).toEqual(["code", "t"]);
    const promises = async (): Promise<string> => "A sentence.";
    // @ts-expect-error — the sentence is answered at once, not promised.
    const promised: WebFragmentText<typeof orgAuthRefusalTextPoint> = promises;
    expect(promised).toBe(promises);
  });
});

describe("the chat room's place beside the slots", () => {
  it("a point that loads, handed no props: its `load` receives the organization, the request's URL and whether a proposed slot stands to be confirmed, and its component receives `data` alone", async () => {
    expect(messageThreadSlotsAsidePoint).toStrictEqual({
      id: "message-thread.slots-aside",
      kind: "fragment",
      load: true,
    });
    const load: WebFragmentLoad<typeof messageThreadSlotsAsidePoint> = async ({
      organizationId,
      url,
      hasConfirmableProposedSlot,
    }) =>
      hasConfirmableProposedSlot ? { organizationId, returnPath: new URL(url).pathname } : null;
    expect(
      await load({
        organizationId: "org-1",
        url: "http://localhost/messages/t-1?x=1",
        hasConfirmableProposedSlot: true,
      }),
    ).toStrictEqual({ organizationId: "org-1", returnPath: "/messages/t-1" });
    expect(
      await load({
        organizationId: "org-1",
        url: "http://localhost/messages/t-1",
        hasConfirmableProposedSlot: false,
      }),
    ).toBeNull();
    const loadArgs: MessageThreadSlotsAsideLoadArgs = {
      organizationId: "org-1",
      url: "http://localhost/messages/t-1",
      hasConfirmableProposedSlot: true,
    };
    expect(Object.keys(loadArgs).sort()).toEqual([
      "hasConfirmableProposedSlot",
      "organizationId",
      "url",
    ]);
    const typed: Parameters<WebFragmentLoad<typeof messageThreadSlotsAsidePoint>>[0] = loadArgs;
    expect(typed).toBe(loadArgs);
    const answersText = (): string => "not an object";
    // @ts-expect-error — the data is the module's own JSON object, never a bare string.
    const refusedData: WebFragmentLoad<typeof messageThreadSlotsAsidePoint> = answersText;
    expect(refusedData).toBe(answersText);

    const data: MessageThreadSlotsAsideData = { returnPath: "/messages/t-1" };
    const props: WebFragmentProps<typeof messageThreadSlotsAsidePoint> = { data };
    expect(Object.keys(props)).toEqual(["data"]);
    const same: IsNever<
      Exclude<
        WebFragmentProps<typeof messageThreadSlotsAsidePoint>,
        { readonly data: MessageThreadSlotsAsideData }
      >
    > = true;
    expect(same).toBe(true);
  });
});

describe("the members tab's place in a row's menu", () => {
  it("a point that loads, handed the row's person, the page's submission path and the menu's face: its `load` receives the organization and the people on the page, and its component receives `personId`, `name`, `busy`, `submit`, `confirming`, `askConfirm` and `data`", async () => {
    expect(orgMembersRowMenuPoint).toStrictEqual({
      id: "org-members.row-menu",
      kind: "fragment",
      load: true,
    });
    const load: WebFragmentLoad<typeof orgMembersRowMenuPoint> = async ({
      organizationId,
      personIds,
    }) => (organizationId === "org-1" ? { marked: personIds } : null);
    expect(await load({ organizationId: "org-1", personIds: ["person-1"] })).toStrictEqual({
      marked: ["person-1"],
    });
    expect(await load({ organizationId: "org-2", personIds: ["person-1"] })).toBeNull();
    const loadArgs: OrgMembersRowMenuLoadArgs = { organizationId: "org-1", personIds: [] };
    expect(Object.keys(loadArgs).sort()).toEqual(["organizationId", "personIds"]);
    const typed: Parameters<WebFragmentLoad<typeof orgMembersRowMenuPoint>>[0] = loadArgs;
    expect(typed).toBe(loadArgs);

    const data: OrgMembersRowMenuData = { marked: ["person-1"] };
    const props: WebFragmentProps<typeof orgMembersRowMenuPoint> = {
      personId: "person-1",
      name: "A member",
      busy: false,
      submit: (formData: FormData): boolean => formData.has("intent"),
      confirming: false,
      askConfirm: () => {},
      data,
    };
    const declared: OrgMembersRowMenuProps = props;
    expect(Object.keys(declared).sort()).toEqual([
      "askConfirm",
      "busy",
      "confirming",
      "data",
      "name",
      "personId",
      "submit",
    ]);
    // No `saved`: the menu is closed when the answer lands, so the page says the completion.
    const same: IsNever<
      Exclude<
        WebFragmentProps<typeof orgMembersRowMenuPoint>,
        OrgMembersRowMenuProps & { readonly data: OrgMembersRowMenuData }
      >
    > = true;
    expect(same).toBe(true);
    const noSaved: IsNever<
      Extract<keyof WebFragmentProps<typeof orgMembersRowMenuPoint>, "saved">
    > = true;
    expect(noSaved).toBe(true);
  });
});

describe("the employer report's place beside the market", () => {
  it("a point that loads, handed the page's submission path and the viewer's time zone: its `load` receives the organization and the viewer, and its component receives `busy`, `submit`, `saved`, `timeZone` and `data`", async () => {
    expect(reportMarketAsidePoint).toStrictEqual({
      id: "report.market-aside",
      kind: "fragment",
      load: true,
    });
    const load: WebFragmentLoad<typeof reportMarketAsidePoint> = async ({
      organizationId,
      personId,
    }) => (organizationId === "org-1" ? { viewer: personId } : null);
    expect(await load({ organizationId: "org-1", personId: "person-1" })).toStrictEqual({
      viewer: "person-1",
    });
    expect(await load({ organizationId: "org-2", personId: "person-1" })).toBeNull();
    const loadArgs: ReportMarketAsideLoadArgs = { organizationId: "org-1", personId: "person-1" };
    expect(Object.keys(loadArgs).sort()).toEqual(["organizationId", "personId"]);
    const typed: Parameters<WebFragmentLoad<typeof reportMarketAsidePoint>>[0] = loadArgs;
    expect(typed).toBe(loadArgs);
    const answersText = (): string => "not an object";
    // @ts-expect-error — the data is the module's own JSON object, never a bare string.
    const refusedData: WebFragmentLoad<typeof reportMarketAsidePoint> = answersText;
    expect(refusedData).toBe(answersText);

    const submit = (formData: FormData): boolean => formData.has("_action");
    const data: ReportMarketAsideData = { viewer: "person-1" };
    const props: WebFragmentProps<typeof reportMarketAsidePoint> = {
      busy: false,
      submit,
      saved: { ok: true, intent: "x" },
      timeZone: "Asia/Tokyo",
      data,
    };
    const declared: ReportMarketAsideProps = props;
    expect(Object.keys(declared).sort()).toEqual(["busy", "data", "saved", "submit", "timeZone"]);
    const same: IsNever<
      Exclude<
        WebFragmentProps<typeof reportMarketAsidePoint>,
        ReportMarketAsideProps & { readonly data: ReportMarketAsideData }
      >
    > = true;
    expect(same).toBe(true);
  });
});

describe("the candidate report's place beside the market", () => {
  it("a point that loads, handed the viewer's time zone alone: its `load` receives the person's lower bounds per currency and nothing else, and its component receives `timeZone` and `data`", async () => {
    expect(reportsMarketAsidePoint).toStrictEqual({
      id: "reports.market-aside",
      kind: "fragment",
      load: true,
    });
    const load: WebFragmentLoad<typeof reportsMarketAsidePoint> = async ({
      salaryMinByCurrency,
    }) => ("JPY" in salaryMinByCurrency ? { floors: salaryMinByCurrency } : null);
    expect(await load({ salaryMinByCurrency: { JPY: 6_000_000 } })).toStrictEqual({
      floors: { JPY: 6_000_000 },
    });
    expect(await load({ salaryMinByCurrency: {} })).toBeNull();
    const loadArgs: ReportsMarketAsideLoadArgs = { salaryMinByCurrency: { JPY: 6_000_000 } };
    expect(Object.keys(loadArgs)).toEqual(["salaryMinByCurrency"]);
    const typed: Parameters<WebFragmentLoad<typeof reportsMarketAsidePoint>>[0] = loadArgs;
    expect(typed).toBe(loadArgs);
    const answersText = (): string => "not an object";
    // @ts-expect-error — the data is the module's own JSON object, never a bare string.
    const refusedData: WebFragmentLoad<typeof reportsMarketAsidePoint> = answersText;
    expect(refusedData).toBe(answersText);

    // The viewer's time zone alone: no submission path, the page has nothing to write here.
    const data: ReportsMarketAsideData = { floors: { JPY: 6_000_000 } };
    const props: WebFragmentProps<typeof reportsMarketAsidePoint> = {
      timeZone: "Asia/Tokyo",
      data,
    };
    const declared: ReportsMarketAsideProps = props;
    expect(Object.keys(declared).sort()).toEqual(["data", "timeZone"]);
    const same: IsNever<
      Exclude<
        WebFragmentProps<typeof reportsMarketAsidePoint>,
        ReportsMarketAsideProps & { readonly data: ReportsMarketAsideData }
      >
    > = true;
    expect(same).toBe(true);
  });
});

describe("the staff home's status strip", () => {
  it("a point that loads, handed no props: its `load` receives the organization and the viewer, and its component receives `data` alone", () => {
    expect(homeStatusStripPoint).toStrictEqual({
      id: "home.status-strip",
      kind: "fragment",
      load: true,
    });
    type Handed = keyof Parameters<WebFragmentLoad<typeof homeStatusStripPoint>>[0];
    const sameArgs: IsNever<
      | Exclude<Handed, "organizationId" | "personId">
      | Exclude<"organizationId" | "personId", Handed>
    > = true;
    expect(sameArgs).toBe(true);
    const answersText = (): string => "not an object";
    // @ts-expect-error — the data is the module's own JSON object, never a bare string.
    const refusedData: WebFragmentLoad<typeof homeStatusStripPoint> = answersText;
    expect(refusedData).toBe(answersText);

    type Props = keyof WebFragmentProps<typeof homeStatusStripPoint>;
    const onlyData: IsNever<Exclude<Props, "data"> | Exclude<"data", Props>> = true;
    expect(onlyData).toBe(true);
  });
});

describe("the types a module writes a fragment against", () => {
  const plain = declareWebFragmentPoint<{ readonly label: string }>("a.plain");
  const loaded = declareWebFragmentPoint<
    { readonly label: string },
    { readonly seed: number },
    { readonly count: number }
  >("a.loaded", { load: true });

  it("a component at a point that loads receives the point's props and `data`", () => {
    const component = (props: WebFragmentProps<typeof loaded>): string =>
      `${props.label}:${props.data.count}`;
    void component({ label: "x", data: { count: 2 } });
    // A component that needs a prop the point does not hand over is not one for this point.
    const needsMore = (props: { label: string; data: { count: number }; extra: string }): string =>
      props.extra;
    // @ts-expect-error — `extra` is not among what the point hands a component.
    const refused: (props: WebFragmentProps<typeof loaded>) => string = needsMore;
    void refused;
  });

  it("a component at a point that does not load receives the props and no `data`", () => {
    const component = (props: WebFragmentProps<typeof plain>): string => props.label;
    void component({ label: "x" });
    const readsData = (props: { label: string; data: { count: number } }): number =>
      props.data.count;
    // @ts-expect-error — a point that does not load hands over no `data`.
    const refused: (props: WebFragmentProps<typeof plain>) => number = readsData;
    void refused;
  });

  it("a `load` receives what the point declared, and may answer nothing", async () => {
    const load: WebFragmentLoad<typeof loaded> = ({ seed }) => (seed > 0 ? { count: seed } : null);
    await load({ seed: 2 });
    await load({ seed: 0 });
    const asynchronous: WebFragmentLoad<typeof loaded> = async () => undefined;
    await asynchronous({ seed: 1 });
    const needsMore = (args: { seed: number; viewer: string }): { count: number } => ({
      count: args.seed + args.viewer.length,
    });
    // @ts-expect-error — a `load` that needs more than the point's arguments is refused.
    const refused: WebFragmentLoad<typeof loaded> = needsMore;
    void refused;
  });

  it("a point that does not load has no `load` type", () => {
    const none: IsNever<WebFragmentLoad<typeof plain>> = true;
    // Not vacuous: the same question about the point that loads answers no.
    const some: IsNever<WebFragmentLoad<typeof loaded>> = false;
    void none;
    void some;
  });

  it("a text point's function receives what the point declared and answers a sentence or null", () => {
    const point = declareWebTextPoint<{ readonly code: string }>("a.text");
    const text: WebFragmentText<typeof point> = ({ code }) =>
      code === "known" ? "A sentence." : null;
    void text({ code: "known" });
    void text({ code: "other" });
    const needsMore = (args: { code: string; locale: string }): string => args.code + args.locale;
    // @ts-expect-error — a function that needs more than the point's arguments is refused.
    const refused: WebFragmentText<typeof point> = needsMore;
    void refused;
    const promises = async (): Promise<string> => "A sentence.";
    // @ts-expect-error — the sentence is answered at once, not promised.
    const promised: WebFragmentText<typeof point> = promises;
    void promised;
  });

  it("the kinds of point have no type in common: a text point is not one a component goes to", () => {
    const text = declareWebTextPoint<{ readonly code: string }>("a.text");
    const noProps: IsNever<WebFragmentProps<typeof text>> = true;
    const noLoad: IsNever<WebFragmentLoad<typeof text>> = true;
    const noTextAtPlain: IsNever<WebFragmentText<typeof plain>> = true;
    const noTextAtLoaded: IsNever<WebFragmentText<typeof loaded>> = true;
    // Not vacuous: each question answers no for the kind of point the type is for.
    const props: IsNever<WebFragmentProps<typeof plain>> = false;
    const sentence: IsNever<WebFragmentText<typeof text>> = false;
    void noProps;
    void noLoad;
    void noTextAtPlain;
    void noTextAtLoaded;
    void props;
    void sentence;
  });

  it("a point's props cannot take the two names the page's side uses", () => {
    // @ts-expect-error — `data` is how a loaded point's component receives its data.
    const takesData = declareWebFragmentPoint<{ data: string }>("a.takes-data");
    // @ts-expect-error — `point` is how the page names the point it renders.
    const takesPoint = declareWebFragmentPoint<{ point: string }>("a.takes-point");
    void takesData;
    void takesPoint;
  });
});
