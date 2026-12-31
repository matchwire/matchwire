// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  createRoutesStub,
  data,
  type RouteObject,
  RouterProvider,
  useLoaderData,
} from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { readLandingMark } from "../components/landing-focus";
import { PolicySwitchRow } from "../components/policy-switch-row";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import enJobs from "../locales/en/jobs.json";
import enOrg from "../locales/en/org.json";
import jaJobs from "../locales/ja/jobs.json";
import jaOrg from "../locales/ja/org.json";
import zhHansJobs from "../locales/zh-Hans/jobs.json";
import zhHansOrg from "../locales/zh-Hans/org.json";
import zhHantJobs from "../locales/zh-Hant/jobs.json";
import zhHantOrg from "../locales/zh-Hant/org.json";
import { inputByTestId, setInputValue } from "../testing/ime-interaction-test-utils";
import type { Route } from "./+types/org-auth";
import OrgAuthPage, { shouldRevalidate } from "./org-auth";
import { unpressable } from "../testing/unpressable";

/**
 * The component table of a build with a fragment at `org-auth.policies`
 * and one at `org-auth.provisioning`, swapped per test: empty, as a
 * community build's, unless a test fills it.
 */
const table = vi.hoisted(() => ({ components: {} as Record<string, unknown> }));
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return table.components;
  },
}));

/**
 * A fake fragment at the policies point: a card-shaped block with its own
 * heading, wearing what the page handed it (`busy`, `data`) as attributes,
 * and one button that puts a module's intent on the page's rail.
 */
function TestEePolicies({
  busy,
  submit,
  data,
}: {
  readonly busy: boolean;
  readonly submit: (formData: FormData) => boolean;
  readonly data: { readonly sso?: boolean };
}) {
  return (
    <div data-testid="test-ee-policies" data-busy={String(busy)} data-sso={String(data.sso)}>
      <h2>test ee policies</h2>
      <button
        type="button"
        data-testid="test-ee-policies-press"
        onClick={() => {
          const formData = new FormData();
          formData.set("intent", "test-ee-intent");
          submit(formData);
        }}
      >
        press
      </button>
    </div>
  );
}

/**
 * A fake fragment at the provisioning point: the same shape, wearing the
 * keys of the data the page handed it and the intent of the rail's latest
 * answer (`saved`, by either leg) as attributes.
 */
function TestEeProvisioning({
  busy,
  submit,
  data,
  saved,
}: {
  readonly busy: boolean;
  readonly submit: (formData: FormData) => boolean;
  readonly data: Readonly<Record<string, unknown>>;
  readonly saved: Readonly<Record<string, unknown>> | undefined;
}) {
  return (
    <div
      data-testid="test-ee-provisioning"
      data-busy={String(busy)}
      data-keys={Object.keys(data).join(",")}
      data-saved-intent={typeof saved?.intent === "string" ? saved.intent : ""}
    >
      <h2>test ee provisioning</h2>
      <button
        type="button"
        data-testid="test-ee-provisioning-press"
        onClick={() => {
          const formData = new FormData();
          formData.set("intent", "test-ee-intent");
          submit(formData);
        }}
      >
        press
      </button>
    </div>
  );
}

const POLICIES_POINT_ID = "org-auth.policies";
const PROVISIONING_POINT_ID = "org-auth.provisioning";

/** A build with the fake at the policies point; cleared after every test. */
function withPoliciesFragment(): void {
  table.components = { [POLICIES_POINT_ID]: TestEePolicies };
}

/** A build with a fake at each of the two points. */
function withBothFragments(): void {
  table.components = {
    [POLICIES_POINT_ID]: TestEePolicies,
    [PROVISIONING_POINT_ID]: TestEeProvisioning,
  };
}

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

type LoaderData = Route.ComponentProps["loaderData"];

const PROVIDER_ID = "11111111-1111-4111-8111-111111111111";
const SAML_PROVIDER_ID = "33333333-3333-4333-8333-333333333333";

const PROVIDERS = [
  {
    id: PROVIDER_ID,
    providerId: "google-p1",
    type: "google",
    issuer: "https://accounts.google.com",
    domain: "example.co.jp",
    clientId: "client-1",
    acsOrCallbackUrl: "https://app.example/api/org-auth/sso/callback/google-p1",
    spMetadataUrl: "https://app.example/api/org-auth/sso/saml2/sp/metadata?providerId=google-p1",
    createdAt: "2026-07-01T00:00:00.000Z",
  },
];

/** The page's own data: the same in every edition — a module's cards add theirs under their points. */
const LOADER_DATA = {
  metaTitle: "Authentication — matchwire",
  forbidden: null,
  twoFactor: { required: false, viewerUnregistered: false },
  providers: PROVIDERS,
} as unknown as LoaderData;

/** A fragment's load answered at the policies point: what the page hands the fake as `data`. */
const POLICIES_LOADER_DATA = {
  ...(LOADER_DATA as Record<string, unknown>),
  [POLICIES_POINT_ID]: { sso: false },
} as unknown as LoaderData;

/** A fragment's load answered at the provisioning point: JSON the module owns. */
const PROVISIONING_LOADER_DATA = {
  ...(LOADER_DATA as Record<string, unknown>),
  [PROVISIONING_POINT_ID]: { base: "https://app.example/x" },
} as unknown as LoaderData;

/** Both points answered. */
const BOTH_LOADER_DATA = {
  ...(POLICIES_LOADER_DATA as Record<string, unknown>),
  [PROVISIONING_POINT_ID]: { base: "https://app.example/x" },
} as unknown as LoaderData;

/** One OIDC and one SAML registration — both row shapes on one page. */
const MIXED_PROVIDERS = [
  ...PROVIDERS,
  {
    id: SAML_PROVIDER_ID,
    providerId: "saml-p2",
    type: "saml",
    issuer: "https://idp.example/saml",
    domain: "example.com",
    clientId: null,
    acsOrCallbackUrl: "https://app.example/api/org-auth/sso/saml2/sp/acs/saml-p2",
    spMetadataUrl: "https://app.example/api/org-auth/sso/saml2/sp/metadata?providerId=saml-p2",
    createdAt: "2026-07-02T00:00:00.000Z",
  },
];

const MIXED_LOADER_DATA = {
  ...(LOADER_DATA as Record<string, unknown>),
  providers: MIXED_PROVIDERS,
} as unknown as LoaderData;

const LOCALE_ORGS = [
  ["ja", jaOrg],
  ["en", enOrg],
  ["zh-Hans", zhHansOrg],
  ["zh-Hant", zhHantOrg],
] as const;

/** Every string value under a catalog node, with its dotted key. */
function catalogStrings(node: unknown, prefix: string): Array<[string, string]> {
  if (typeof node === "string") return [[prefix, node]];
  if (node === null || typeof node !== "object") return [];
  return Object.entries(node).flatMap(([key, value]) => catalogStrings(value, `${prefix}.${key}`));
}

/**
 * The cards' headings in document order: CardTitle's default level is h2
 * (a card under the frame's h1 is a section), so the frame's own tab
 * heading — the one other h2 — is left out.
 */
function cardHeadings(): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("h2")).filter(
    (node) => node.dataset.testid !== "org-tab-heading",
  );
}

/** The Card a heading sits in — the heading is the card's direct child. */
function cardOf(heading: string): HTMLElement {
  const title = cardHeadings().find((node) => node.textContent === heading);
  const card = title?.parentElement;
  if (card === null || card === undefined) throw new Error(`card "${heading}" missing`);
  return card;
}

/** The whole text of each registered row in MIXED_PROVIDERS, in order. */
const OIDC_ROW_TEXT = [
  jaOrg.sso.typeGoogle,
  jaOrg.sso.statusActive,
  jaOrg.sso.deleteStart,
  jaOrg.sso.domainLabel,
  "example.co.jp",
  jaOrg.sso.clientIdLabel,
  "client-1",
  jaOrg.sso.callbackLabel,
  "https://app.example/api/org-auth/sso/callback/google-p1",
].join("");
const SAML_ROW_TEXT = [
  jaOrg.sso.typeSaml,
  jaOrg.sso.statusActive,
  jaOrg.sso.deleteStart,
  jaOrg.sso.domainLabel,
  "example.com",
  jaOrg.sso.issuerLabel,
  "https://idp.example/saml",
  jaOrg.sso.spMetadataLabel,
  "https://app.example/api/org-auth/sso/saml2/sp/metadata?providerId=saml-p2",
  jaOrg.sso.acsLabel,
  "https://app.example/api/org-auth/sso/saml2/sp/acs/saml-p2",
].join("");

async function remount(loaderData: LoaderData): Promise<void> {
  act(() => {
    root.unmount();
  });
  container.remove();
  await mount(loaderData);
}

const EMPTY_LOADER_DATA = {
  ...(LOADER_DATA as Record<string, unknown>),
  providers: [],
} as unknown as LoaderData;

/** The 2FA policy stored ON — the switch reads the loader, never local truth. */
const REQUIRED_LOADER_DATA = {
  ...(LOADER_DATA as Record<string, unknown>),
  twoFactor: { required: true, viewerUnregistered: false },
} as unknown as LoaderData;

/** The viewer the requirement would hold: no TOTP of their own, no IdP session (D-258). */
const UNREGISTERED_LOADER_DATA = {
  ...(LOADER_DATA as Record<string, unknown>),
  twoFactor: { required: false, viewerUnregistered: true },
} as unknown as LoaderData;

/**
 * Every intent a standing <form> under `formRoot` could post: walked through
 * each form's own `elements`, so any named control (an input, a select, a
 * textarea, a submitter button inside the form or one associated by `form=`
 * from outside) counts — the rail submits via the submitter, so a
 * button-borne intent is a form too. The policies must not be among them.
 * `formRoot` defaults to the page; the add modal renders in a body-level
 * portal, so its caller passes the document.
 */
function standingFormIntents(formRoot: ParentNode = container): string[] {
  return Array.from(formRoot.querySelectorAll("form")).flatMap((form) =>
    Array.from(form.elements).flatMap((control) =>
      "name" in control &&
      control.name === "intent" &&
      "value" in control &&
      typeof control.value === "string"
        ? [control.value]
        : [],
    ),
  );
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Array<Record<string, unknown>>;
let responses: unknown[];
let loaderRuns: number;

async function mount(
  loaderData: LoaderData = LOADER_DATA,
  options: {
    /**
     * A parent layout whose loader revalidates SLOWLY after every action (the
     * staff shell's own loaders in the real app): the fetcher's answer is
     * readable while the rail is still `loading`, which is the gap a move
     * made on the answer alone would leave the "saved" toast in.
     */
    slowParent?: boolean;
  } = {},
): Promise<void> {
  received = [];
  responses = [];
  loaderRuns = 0;
  function Host() {
    const hostData = useLoaderData() as LoaderData;
    return <OrgAuthPage {...({ loaderData: hostData } as unknown as Route.ComponentProps)} />;
  }
  const routes: RouteObject[] = [
    {
      path: "/org/auth",
      loader: (): LoaderData => {
        loaderRuns += 1;
        return loaderData;
      },
      action: async ({ request }) => {
        received.push(Object.fromEntries((await request.formData()).entries()));
        return responses.shift() ?? { ok: true, intent: "delete" };
      },
      shouldRevalidate,
      HydrateFallback: () => null,
      Component: Host,
    },
    // Where the policy answer sends the submitter it just put behind the
    // gate (D-258): the onboarding page's h1, the landing's target.
    { path: "/org/onboarding", element: <h1 data-testid="landed">Account setup</h1> },
  ];
  router = createMemoryRouter(
    options.slowParent === true
      ? [
          {
            path: "/",
            loader: () => new Promise((resolve) => setTimeout(() => resolve({}), 20)),
            children: routes,
          },
        ]
      : routes,
    { initialEntries: ["/org/auth"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
        <Toaster />
      </I18nextProvider>,
    );
  });
  // The initial loader resolves asynchronously; settle before interacting.
  await flush();
  if (options.slowParent === true) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await flush();
  }
}

afterEach(async () => {
  table.components = {};
  // Drain the module-level toast store (close every live toast) so entries
  // never leak into the next test's fresh Toaster.
  for (const close of Array.from(
    document.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
  )) {
    await act(async () => close.click());
  }
  act(() => {
    root.unmount();
  });
  container.remove();
});

/** Let the router process a response/revalidation before asserting. */
async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function byTestId(testId: string): HTMLElement {
  // The add modal renders in a body-level portal, so search the DOCUMENT.
  const element = document.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
}

function queryTestId(testId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-testid='${testId}']`);
}

async function click(testId: string): Promise<void> {
  await act(async () => {
    byTestId(testId).click();
  });
}

function toasts(text: string): HTMLElement[] {
  return Array.from(document.querySelectorAll<HTMLElement>("[data-testid='toast']")).filter(
    (node) => node.textContent?.includes(text) === true,
  );
}

/** Open the add modal and fill the default (Google/OIDC) field set. */
async function openAndFillAddModal(): Promise<void> {
  await click("org-sso-add-open");
  await setInputValue(inputByTestId(document.body, "org-sso-domain"), "example.co.jp");
  await setInputValue(inputByTestId(document.body, "org-sso-client-id"), "new-client");
  await setInputValue(inputByTestId(document.body, "org-sso-client-secret"), "new-secret");
}

async function selectProviderType(value: "google" | "entra" | "saml"): Promise<void> {
  const select = document.querySelector<HTMLSelectElement>("[data-testid='org-sso-type']");
  if (select === null) throw new Error("org-sso-type missing");
  await act(async () => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("AC1: shows two base cards or four ordered cards with extensions and no permanent IdP form", async () => {
  await mount();
  const headings = () => cardHeadings().map((node) => node.textContent ?? "");
  expect(headings()).toEqual([jaOrg.auth.twoFactorHeading, jaOrg.sso.heading]);
  expect(queryTestId("test-ee-policies")).toBeNull();
  expect(queryTestId("test-ee-provisioning")).toBeNull();

  withBothFragments();
  await remount(BOTH_LOADER_DATA);
  expect(headings()).toEqual([
    jaOrg.auth.twoFactorHeading,
    jaOrg.sso.heading,
    "test ee policies",
    "test ee provisioning",
  ]);
  // The page hands each fragment the loaded data and the rail's idle state.
  expect(byTestId("test-ee-policies").getAttribute("data-sso")).toBe("false");
  expect(byTestId("test-ee-policies").getAttribute("data-busy")).toBe("false");
  expect(byTestId("test-ee-provisioning").getAttribute("data-keys")).toBe("base");
  expect(byTestId("test-ee-provisioning").getAttribute("data-busy")).toBe("false");
  expect(byTestId("test-ee-provisioning").getAttribute("data-saved-intent")).toBe("");
  // Each point draws on its own data: one answered, one card.
  await remount(PROVISIONING_LOADER_DATA);
  expect(headings()).toEqual([
    jaOrg.auth.twoFactorHeading,
    jaOrg.sso.heading,
    "test ee provisioning",
  ]);
  expect(queryTestId("test-ee-policies")).toBeNull();
  // A fragment in the build with no data loaded for it is not drawn.
  await remount(LOADER_DATA);
  expect(queryTestId("test-ee-policies")).toBeNull();
  expect(queryTestId("test-ee-provisioning")).toBeNull();
  // The standing inline form is gone: its fields exist only inside the
  // (closed) modal; the card keeps the one add button.
  expect(queryTestId("org-sso-domain")).toBeNull();
  expect(queryTestId("org-sso-add-modal")).toBeNull();
  expect(document.querySelectorAll("[data-testid='org-sso-add-open']")).toHaveLength(1);
});

function expectDefaultGoogleFields() {
  expect(queryTestId("org-sso-client-id")).toBeTruthy();
  expect(queryTestId("org-sso-client-secret")).toBeTruthy();
  expect(queryTestId("org-sso-entra-tenant")).toBeNull();
  expect(queryTestId("org-sso-metadata")).toBeNull();
}

function expectSamlFields() {
  expect(queryTestId("org-sso-metadata")).toBeTruthy();
  expect(queryTestId("org-sso-client-id")).toBeNull();
  expect(queryTestId("org-sso-entra-tenant")).toBeNull();
}

it("AC2: opens the modal from org-sso-add-open and switches fields by provider type", async () => {
  await mount();
  await click("org-sso-add-open");
  expect(queryTestId("org-sso-add-modal")).toBeTruthy();

  // Default Google: client credentials, no tenant, no metadata.
  expectDefaultGoogleFields();

  // Entra adds the directory (tenant) ID on top of the client credentials.
  await selectProviderType("entra");
  expect(queryTestId("org-sso-entra-tenant")).toBeTruthy();
  expect(queryTestId("org-sso-client-id")).toBeTruthy();

  // SAML swaps the client credentials for the metadata paste box.
  await selectProviderType("saml");
  expectSamlFields();
});

function expectSamlSetupUrls() {
  const samlCard = byTestId("org-sso-registered");
  expect(samlCard.textContent).toContain(
    "https://app.example/api/org-auth/sso/saml2/sp/metadata?providerId=new-p",
  );
  expect(samlCard.textContent).toContain("https://app.example/api/org-auth/sso/saml2/sp/acs/new-p");
}

it("AC3: closes the modal after registration and shows org-sso-registered without a toast", async () => {
  await mount();
  const locationKey = router.state.location.key;

  // The card branches on the RESPONSE's registeredType — OIDC first.
  await openAndFillAddModal();
  responses.push({
    ok: true,
    intent: "register",
    registeredType: "oidc",
    registeredDomain: "example.co.jp",
    acsOrCallbackUrl: "https://app.example/api/org-auth/sso/callback/new-p",
    spMetadataUrl: "https://app.example/api/org-auth/sso/saml2/sp/metadata?providerId=new-p",
  });
  await click("org-sso-register");
  await flush();

  expect(received[0]).toMatchObject({ intent: "register", type: "google" });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  expect(queryTestId("org-sso-add-modal")).toBeNull();
  const oidcCard = byTestId("org-sso-registered");
  expect(oidcCard.textContent).toContain("https://app.example/api/org-auth/sso/callback/new-p");
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(0);

  // The SAML branch carries both IdP-side setup URLs.
  await click("org-sso-add-open");
  await selectProviderType("saml");
  await setInputValue(inputByTestId(document.body, "org-sso-domain"), "example.co.jp");
  const metadata = document.querySelector<HTMLTextAreaElement>("[data-testid='org-sso-metadata']");
  if (metadata === null) throw new Error("org-sso-metadata missing");
  await act(async () => {
    metadata.value = "<md/>";
  });
  responses.push({
    ok: true,
    intent: "register",
    registeredType: "saml",
    registeredDomain: "example.co.jp",
    acsOrCallbackUrl: "https://app.example/api/org-auth/sso/saml2/sp/acs/new-p",
    spMetadataUrl: "https://app.example/api/org-auth/sso/saml2/sp/metadata?providerId=new-p",
  });
  await click("org-sso-register");
  await flush();
  expect(queryTestId("org-sso-add-modal")).toBeNull();
  expectSamlSetupUrls();
  expect(router.state.location.key).toBe(locationKey);
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

it("AC3: shows typed 400 inside the open registration modal", async () => {
  await mount();
  await openAndFillAddModal();
  responses.push(data({ error: "This domain is already registered." }, { status: 400 }));
  await click("org-sso-register");
  await flush();
  expect(queryTestId("org-sso-add-modal")).toBeTruthy();
  expect(byTestId("org-sso-add-error").textContent).toBe("This domain is already registered.");
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

it("AC4: uses the persistent add action only with an empty IdP list", async () => {
  await mount(EMPTY_LOADER_DATA);
  const empty = byTestId("org-sso-empty");
  // The action-less empty state carries no button of its own — the card's
  // one standing add button is the only door.
  expect(empty.querySelector("button")).toBeNull();
  expect(document.querySelectorAll("[data-testid='org-sso-add-open']")).toHaveLength(1);
  expect(queryTestId("org-sso-domain")).toBeNull();
});

it("AC3: omits the SSO abbreviation in both editions", async () => {
  await mount(MIXED_LOADER_DATA);
  expect(document.querySelectorAll("[data-testid='org-sso-provider']")).toHaveLength(2);
  expect(container.textContent).not.toContain("SSO");

  withBothFragments();
  await remount({
    ...(MIXED_LOADER_DATA as Record<string, unknown>),
    [POLICIES_POINT_ID]: { sso: false },
    [PROVISIONING_POINT_ID]: { base: "https://app.example/x" },
  } as unknown as LoaderData);
  expect(document.querySelectorAll("[data-testid='org-sso-provider']")).toHaveLength(2);
  expect(container.textContent).not.toContain("SSO");
});

it("AC4: omits the abbreviation in add and delete dialogs", async () => {
  await mount(MIXED_LOADER_DATA);
  await click("org-sso-add-open");
  expect(queryTestId("org-sso-add-modal")).toBeTruthy();
  expect(document.body.textContent).toContain(jaOrg.sso.domainHint);
  expect(document.body.textContent).not.toContain("SSO");
  await selectProviderType("entra");
  expect(document.body.textContent).not.toContain("SSO");
  await selectProviderType("saml");
  expect(document.body.textContent).not.toContain("SSO");

  await remount(MIXED_LOADER_DATA);
  await click(`org-sso-delete-${PROVIDER_ID}`);
  expect(document.body.textContent).toContain(
    "このドメインのシングルサインオンは使えなくなります。",
  );
  expect(document.body.textContent).not.toContain("SSO");
});

function expectRefusalKeysRead(values: [string, string][]) {
  const keys = values.map(([key]) => key);
  expect(keys).toContain("sso.errors.notFound");
  expect(keys).toContain("sso.deleteConfirmQuestion");
}

it("AC5: excludes the abbreviation from auth and sso values in all four locales", () => {
  for (const [locale, org] of LOCALE_ORGS) {
    const values = [...catalogStrings(org.auth, "auth"), ...catalogStrings(org.sso, "sso")];
    // A sweep over nothing passes: the two refusals are among what was read.
    expectRefusalKeysRead(values);
    const hits = values.filter(([, value]) => value.includes("SSO")).map(([key]) => key);
    expect(hits, locale).toEqual([]);
  }
});

it("AC7: limits two-factor card text to heading, switch label and consequence (D-171, D-258)", async () => {
  await mount();
  expect(cardOf(jaOrg.auth.twoFactorHeading).textContent).toBe(
    `${jaOrg.auth.twoFactorHeading}${jaOrg.auth.twoFactorRequire}${jaOrg.auth.twoFactorRequireNote}`,
  );
});

it("always shows the consequence, adds enrollment guidance only when needed and references all notes via aria-describedby", async () => {
  await mount(UNREGISTERED_LOADER_DATA);
  const note = byTestId("org-2fa-policy-note");
  const unregistered = byTestId("org-2fa-policy-unregistered-note");
  expect(note.textContent).toBe(jaOrg.auth.twoFactorRequireNote);
  expect(unregistered.textContent).toBe(jaOrg.auth.twoFactorUnregisteredNote);
  expect(document.querySelectorAll("[role='switch']")).toHaveLength(1);
  const describedBy = byTestId("org-2fa-policy-switch").getAttribute("aria-describedby");
  expect(note.id).not.toBe("");
  expect(unregistered.id).not.toBe("");
  expect(describedBy?.split(" ").sort()).toEqual([note.id, unregistered.id].sort());
  // The name stays the label's (D-170): the note describes, never names.
  expect(byTestId("org-2fa-policy-switch").getAttribute("aria-labelledby")).toBe(
    byTestId("org-2fa-policy-label").id,
  );
  act(() => {
    root.unmount();
  });
  container.remove();

  await mount();
  expect(byTestId("org-2fa-policy-note").textContent).toBe(jaOrg.auth.twoFactorRequireNote);
  expect(queryTestId("org-2fa-policy-unregistered-note")).toBeNull();
  expect(document.querySelectorAll("[role='switch']")).toHaveLength(1);
  expect(byTestId("org-2fa-policy-switch").getAttribute("aria-describedby")).toBe(
    byTestId("org-2fa-policy-note").id,
  );
  // AC5: a row without a note carries no `aria-describedby` (the fragment's row).
  expect(
    renderToStaticMarkup(
      <PolicySwitchRow
        label="x"
        checked={false}
        disabled={false}
        onToggle={() => {}}
        testId="bare"
      />,
    ),
  ).not.toContain("aria-describedby");
});

it("shows only the consequence for enrolled viewers with mandatory authentication", async () => {
  await mount(REQUIRED_LOADER_DATA);
  expect(byTestId("org-2fa-policy-note").textContent).toBe(jaOrg.auth.twoFactorRequireNote);
  expect(queryTestId("org-2fa-policy-unregistered-note")).toBeNull();
});

it("toasts once before marked navigation without revalidation for sentTo and stays put otherwise", async () => {
  // The shell's loaders revalidate after the action, slowly: the move must
  // wait for the rail to go idle, or the page leaves before it says "saved".
  await mount(UNREGISTERED_LOADER_DATA, { slowParent: true });
  const locationKey = router.state.location.key;
  const runsBefore = loaderRuns;

  responses.push({
    ok: true,
    intent: "set-2fa-policy",
    sentTo: "/org/onboarding?returnTo=%2Forg%2Fauth",
  });
  await click("org-2fa-policy-switch");
  // The slow parent runs twice (the revalidation, then the move): settle
  // until the router is idle again.
  for (let round = 0; round < 10; round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    await flush();
    if (router.state.navigation.state === "idle" && router.state.location.pathname !== "/org/auth")
      break;
  }
  expect(received[0]).toEqual({ intent: "set-2fa-policy", required: "on" });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.pathname).toBe("/org/onboarding");
  expect(router.state.location.search).toBe("?returnTo=%2Forg%2Fauth");
  expect(router.state.location.key).not.toBe(locationKey);
  expect(readLandingMark(router.state.location.state).marked).toBe(true);
  expect(byTestId("landed")).toBeDefined();
  // The page's own move, not the loader's redirect: no revalidation ran.
  expect(loaderRuns).toBe(runsBefore);
  expect(toasts(jaOrg.auth.twoFactorSaved)).toHaveLength(1);
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(1);
});

it("AC8: limits the empty free edition card to heading, guidance and add action without admin wording", async () => {
  await mount(MIXED_LOADER_DATA);
  const registered = cardOf(jaOrg.sso.heading);
  expect(registered.textContent).not.toContain("管理者");
  // Whole-card equality: a closing sentence in any wording has nowhere to sit.
  expect(registered.textContent).toBe(
    `${jaOrg.sso.heading}${OIDC_ROW_TEXT}${SAML_ROW_TEXT}${jaOrg.sso.addOpen}`,
  );

  await remount(EMPTY_LOADER_DATA);
  const card = cardOf(jaOrg.sso.heading);
  expect(card.textContent).not.toContain("管理者");
  expect(card.textContent).toBe(`${jaOrg.sso.heading}${jaOrg.sso.empty}${jaOrg.sso.addOpen}`);
});

it("AC9: shows type, enabled status and values without explanatory text on registered rows", async () => {
  await mount(MIXED_LOADER_DATA);
  const rows = Array.from(
    document.querySelectorAll<HTMLElement>("[data-testid='org-sso-provider']"),
  );
  expect(rows).toHaveLength(2);
  const [oidc, saml] = rows;
  if (oidc === undefined || saml === undefined) throw new Error("rows missing");
  for (const row of rows) {
    expect(row.querySelectorAll("p")).toHaveLength(0);
    expect(row.textContent).not.toContain("この登録で");
  }
  // Whole-row equality: a sentence in a span or a div has nowhere to sit either.
  expect(oidc.textContent).toBe(OIDC_ROW_TEXT);
  expect(saml.textContent).toBe(SAML_ROW_TEXT);
});

it("AC12: omits enforcement and extension ids in both fixtures with empty extension slots", async () => {
  await mount();
  expect(queryTestId("org-sso-policy-switch")).toBeNull();
  expect(queryTestId("test-ee-policies")).toBeNull();
  expect(queryTestId("test-ee-provisioning")).toBeNull();

  // Data under a point with no fragment in the build draws nothing either.
  await remount(BOTH_LOADER_DATA);
  expect(queryTestId("org-sso-policy-switch")).toBeNull();
  expect(queryTestId("test-ee-policies")).toBeNull();
  expect(queryTestId("test-ee-provisioning")).toBeNull();
});

it("toasts once on deletion and notifies both injected fragments on completion", async () => {
  withBothFragments();
  await mount(BOTH_LOADER_DATA);
  const locationKey = router.state.location.key;

  responses.push({ ok: true, intent: "delete" });
  await click(`org-sso-delete-${PROVIDER_ID}`);
  await click(`org-sso-delete-submit-${PROVIDER_ID}`);
  await flush();
  expect(received[0]).toEqual({ intent: "delete", id: PROVIDER_ID });
  expect(toasts(jaOrg.sso.deletedNote)).toHaveLength(1);
  // The rail's latest answer reaches the module's card as `saved`.
  expect(byTestId("test-ee-provisioning").getAttribute("data-saved-intent")).toBe("delete");

  // A module's own completion rides the same rail into the same `saved`.
  responses.push({ ok: true, intent: "test-ee-intent", shownOnce: "value" });
  await click("test-ee-provisioning-press");
  await flush();
  expect(received[1]).toEqual({ intent: "test-ee-intent" });
  expect(byTestId("test-ee-provisioning").getAttribute("data-saved-intent")).toBe("test-ee-intent");
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(1);
  expect(router.state.location.key).toBe(locationKey);
});

/** A response the test resolves later, holding the fetcher in flight. */
function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void } {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function expectBusy(testId: string): void {
  const control = byTestId(testId) as HTMLButtonElement;
  expect(control.getAttribute("aria-busy")).toBe("true");
  expect(unpressable(control)).toBe(true);
}

/** A hand or field on the same rail while another send runs: disabled, no spinner. */
function expectHeld(testId: string): void {
  const control = byTestId(testId) as HTMLButtonElement;
  expect(control.getAttribute("aria-busy")).toBeNull();
  expect(unpressable(control)).toBe(true);
}

/** The idle face: pressable, no spinner. */
function expectIdle(testId: string): void {
  const control = byTestId(testId) as HTMLButtonElement;
  expect(control.getAttribute("aria-busy")).toBeNull();
  expect(unpressable(control)).toBe(false);
}

it("submits registration once, disables other controls, closes on success and avoids busy state for blank input", async () => {
  await mount();

  // The empty refusal never reaches the rail: no send, no face.
  await click("org-sso-add-open");
  await click("org-sso-register");
  expect(received).toHaveLength(0);
  expectIdle("org-sso-register");
  expect(document.querySelectorAll("[aria-busy='true']")).toHaveLength(0);

  const pending = deferred();
  responses.push(pending.promise);
  await setInputValue(inputByTestId(document.body, "org-sso-domain"), "example.co.jp");
  await setInputValue(inputByTestId(document.body, "org-sso-client-id"), "new-client");
  await setInputValue(inputByTestId(document.body, "org-sso-client-secret"), "new-secret");
  await click("org-sso-register");
  expect(received).toHaveLength(1);
  expectBusy("org-sso-register");
  expectHeld("org-sso-type");
  expectHeld("org-sso-domain");
  expectHeld("org-sso-client-id");
  expectHeld("org-sso-client-secret");
  expectHeld("org-2fa-policy-switch");
  expectHeld(`org-sso-delete-${PROVIDER_ID}`);
  // The second press lands on the disabled button: no click, one arrival.
  await click("org-sso-register");
  expect(received).toHaveLength(1);

  pending.resolve({
    ok: true,
    intent: "register",
    registeredType: "oidc",
    registeredDomain: "example.co.jp",
    acsOrCallbackUrl: "https://app.example/api/org-auth/sso/callback/new-p",
    spMetadataUrl: "https://app.example/api/org-auth/sso/saml2/sp/metadata?providerId=new-p",
  });
  await flush();
  expect(queryTestId("org-sso-add-modal")).toBeNull();
  expect(byTestId("org-sso-registered").textContent).toContain("example.co.jp");
  expectIdle("org-2fa-policy-switch");
  expectIdle(`org-sso-delete-${PROVIDER_ID}`);
  expect(document.querySelectorAll("[aria-busy='true']")).toHaveLength(0);
});

it("labels the single sign-on region by heading and supports focus outside tab order", async () => {
  await mount(MIXED_LOADER_DATA);
  const frame = byTestId(`org-sso-delete-${PROVIDER_ID}`).closest<HTMLElement>("[data-list-frame]");
  if (frame === null) throw new Error("the provider's row stands in no frame");
  const heading = document.getElementById(frame.getAttribute("aria-labelledby") ?? "");
  expect(heading?.textContent).toBe(jaOrg.sso.heading);
  expect(frame.getAttribute("role")).toBe("group");
  expect(frame.tabIndex).toBe(-1);
  frame.focus();
  expect(document.activeElement).toBe(frame);
});

it("collapses confirmed deletion into a busy trigger, ignores competing confirmation and toasts once", async () => {
  await mount(MIXED_LOADER_DATA);
  const pending = deferred();
  responses.push(pending.promise);

  await click(`org-sso-delete-${PROVIDER_ID}`);
  await click(`org-sso-delete-submit-${PROVIDER_ID}`);
  expect(received).toEqual([{ intent: "delete", id: PROVIDER_ID }]);
  // The accepted dispatch folds the question; the returned trigger spins.
  expect(queryTestId(`org-sso-delete-submit-${PROVIDER_ID}`)).toBeNull();
  expectBusy(`org-sso-delete-${PROVIDER_ID}`);
  expectHeld(`org-sso-delete-${SAML_PROVIDER_ID}`);
  expectHeld("org-2fa-policy-switch");
  pending.resolve({ ok: true, intent: "delete" });
  await flush();
  expect(toasts(jaOrg.sso.deletedNote)).toHaveLength(1);
  expectIdle(`org-sso-delete-${PROVIDER_ID}`);

  // Another send in flight (the policy switch): a confirm armed before it
  // and pressed during it is ignored, and the question stays.
  await click(`org-sso-delete-${SAML_PROVIDER_ID}`);
  expect(byTestId(`org-sso-delete-submit-${SAML_PROVIDER_ID}`)).toBeTruthy();
  const pendingPolicy = deferred();
  responses.push(pendingPolicy.promise);
  const policy = byTestId("org-2fa-policy-switch") as HTMLButtonElement;
  policy.focus();
  await click("org-2fa-policy-switch");
  expect(received).toHaveLength(2);
  const confirm = byTestId(`org-sso-delete-submit-${SAML_PROVIDER_ID}`) as HTMLButtonElement;
  expect(unpressable(confirm)).toBe(true);
  confirm.closest("form")?.requestSubmit();
  await flush();
  expect(received).toHaveLength(2);
  expect(queryTestId(`org-sso-delete-submit-${SAML_PROVIDER_ID}`)).toBeTruthy();
  expect(Array.from(document.querySelectorAll("[aria-busy='true']"))).toEqual([policy]);
  expect(policy.hasAttribute("disabled")).toBe(false);
  expect(policy.getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(policy);
  await click("org-2fa-policy-switch");
  expect(received).toHaveLength(2);
  pendingPolicy.resolve({ ok: true, intent: "set-2fa-policy" });
  await flush();
  expect(toasts(jaOrg.sso.deletedNote)).toHaveLength(1);
  expectIdle("org-2fa-policy-switch");
  expect(document.activeElement).toBe(policy);
});

it("AC1: binds one labelled two-factor switch to the loader's checked state", async () => {
  await mount();
  const toggle = byTestId("org-2fa-policy-switch");
  expect(toggle.getAttribute("role")).toBe("switch");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(toggle.hasAttribute("disabled")).toBe(false);
  const label = byTestId("org-2fa-policy-label");
  expect(label.textContent).toBe(jaOrg.auth.twoFactorRequire);
  expect(toggle.getAttribute("aria-labelledby")).toBe(label.id);
  // The coarse-pointer target is the Switch's own wordless label (D-064).
  expect(byTestId("org-2fa-policy-switch-target").getAttribute("for")).toBe(toggle.id);
  // The page's one switch: a module's are the module's fragment's.
  expect(document.querySelectorAll("[role='switch']")).toHaveLength(1);
  act(() => {
    root.unmount();
  });
  container.remove();

  await mount(REQUIRED_LOADER_DATA);
  expect(byTestId("org-2fa-policy-switch").getAttribute("aria-checked")).toBe("true");
});

function expectAddModalWithoutPolicies() {
  const withModal = standingFormIntents(document.body);
  expect(withModal).toContain("register");
  expect(withModal).not.toContain("set-2fa-policy");
}

it("AC2: omits the policy checkbox, save button and form without removing unrelated forms", async () => {
  await mount();
  expect(container.querySelectorAll("input[type='checkbox']")).toHaveLength(0);
  // No no-JS leg for the policy; the show-once and side verbs keep theirs.
  const standing = standingFormIntents();
  expect(standing).not.toContain("set-2fa-policy");
  await click(`org-sso-delete-${PROVIDER_ID}`);
  expect(standingFormIntents()).toContain("delete");
  await click("org-sso-add-open");
  // The opened add modal (a body-level portal) brings neither back either.
  expectAddModalWithoutPolicies();
});

it("AC3/4: enables required authentication via fetcher and toasts once alongside single sign-on", async () => {
  await mount();
  const locationKey = router.state.location.key;

  responses.push({ ok: true, intent: "set-2fa-policy" });
  await click("org-2fa-policy-switch");
  await flush();
  expect(received[0]).toEqual({ intent: "set-2fa-policy", required: "on" });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  expect(toasts(jaOrg.auth.twoFactorSaved)).toHaveLength(1);
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(1);

  // The 2FA card displaced nothing: the SSO card renders on the same tab.
  expect(byTestId("org-2fa-policy-switch")).toBeDefined();
  expect(byTestId("org-sso-add-open")).toBeDefined();
  expect(byTestId("org-sso-provider")).toBeDefined();
});

it("AC3: sends empty required when disabling and waits for the refreshed loader before updating", async () => {
  await mount(REQUIRED_LOADER_DATA);

  responses.push({ ok: true, intent: "set-2fa-policy" });
  await click("org-2fa-policy-switch");
  await flush();
  expect(received[0]).toEqual({ intent: "set-2fa-policy", required: "" });
  // The loader stub still says ON: the thumb follows the loader, not the click.
  expect(byTestId("org-2fa-policy-switch").getAttribute("aria-checked")).toBe("true");
});

it("AC4: matches job condition save feedback in all four locales", () => {
  for (const [org, jobs] of [
    [jaOrg, jaJobs],
    [enOrg, enJobs],
    [zhHansOrg, zhHansJobs],
    [zhHantOrg, zhHantJobs],
  ] as const) {
    expect(org.auth.twoFactorSaved).toBe(jobs.conditions.toast.saved);
  }
});

it("AC5: disables the active switch and passes busy to injected fragments until response", async () => {
  withPoliciesFragment();
  await mount(POLICIES_LOADER_DATA);
  let settle: (value: unknown) => void = () => undefined;
  responses.push(
    new Promise((resolve) => {
      settle = resolve;
    }),
  );
  await click("org-2fa-policy-switch");
  await flush();
  expect(received[0]).toEqual({ intent: "set-2fa-policy", required: "on" });
  // One rail, page-wide exclusion: the module's card is told to wait too.
  expect(unpressable(byTestId("org-2fa-policy-switch"))).toBe(true);
  expect(byTestId("test-ee-policies").getAttribute("data-busy")).toBe("true");
  // A second submission while in flight is ignored, never queued.
  await click("test-ee-policies-press");
  expect(received).toHaveLength(1);

  await act(async () => {
    settle({ ok: true, intent: "set-2fa-policy" });
  });
  await flush();
  expect(unpressable(byTestId("org-2fa-policy-switch"))).toBe(false);
  expect(byTestId("test-ee-policies").getAttribute("data-busy")).toBe("false");
  expect(toasts(jaOrg.auth.twoFactorSaved)).toHaveLength(1);
});

it("AC6: shows extension 400 text in org-sso-error without a toast or changing saved values", async () => {
  withPoliciesFragment();
  await mount(POLICIES_LOADER_DATA);

  responses.push(data({ error: "the module refused" }, { status: 400 }));
  await click("test-ee-policies-press");
  await flush();
  expect(received[0]).toEqual({ intent: "test-ee-intent" });
  expect(byTestId("org-sso-error").textContent).toBe("the module refused");
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  // The page toasts nothing for a module's completion either: that is the module's.
  responses.push({ ok: true, intent: "test-ee-intent" });
  await click("test-ee-policies-press");
  await flush();
  expect(received[1]).toEqual({ intent: "test-ee-intent" });
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
  expect(queryTestId("org-sso-error")).toBeNull();
  expect(byTestId("test-ee-policies").getAttribute("data-sso")).toBe("false");
});

it("shows typed 403 responses outside the modal in org-sso-error without toasting", async () => {
  await mount();

  responses.push(data({ error: "Only administrators may do this." }, { status: 403 }));
  await click("org-2fa-policy-switch");
  await flush();
  expect(byTestId("org-sso-error").textContent).toBe("Only administrators may do this.");
  expect(document.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

it("renders the registration card and notifies extensions from actionData alone without JavaScript", () => {
  const renderWithActionData = (
    actionData: unknown,
    loaderData: LoaderData = LOADER_DATA,
  ): string => {
    const Stub = createRoutesStub([
      {
        path: "/org/auth",
        Component: () => (
          <OrgAuthPage {...({ loaderData, actionData } as unknown as Route.ComponentProps)} />
        ),
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/org/auth"]} />
      </I18nextProvider>,
    );
  };

  const registered = renderWithActionData({
    ok: true,
    intent: "register",
    registeredType: "saml",
    registeredDomain: "example.co.jp",
    acsOrCallbackUrl: "https://app.example/api/org-auth/sso/saml2/sp/acs/no-js",
    spMetadataUrl: "https://app.example/api/org-auth/sso/saml2/sp/metadata?providerId=no-js",
  });
  expect(registered).toContain('data-testid="org-sso-registered"');
  expect(registered).toContain("https://app.example/api/org-auth/sso/saml2/sp/acs/no-js");

  // The plain post's answer is the `saved` a module's card reads on this leg.
  withBothFragments();
  const answered = renderWithActionData(
    { ok: true, intent: "test-ee-intent", shownOnce: "value" },
    BOTH_LOADER_DATA,
  );
  expect(answered).toContain('data-saved-intent="test-ee-intent"');
  const unanswered = renderWithActionData(undefined, BOTH_LOADER_DATA);
  expect(unanswered).toContain('data-saved-intent=""');
});

// The form disables native validation so it can focus the summary and show localized errors.
const REQUIRED_SENTENCE = "入力してください。";

function controlByTestId(testId: string): HTMLInputElement | HTMLTextAreaElement {
  const control = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
    `[data-testid='${testId}']`,
  );
  if (control === null) throw new Error(`${testId} missing`);
  return control;
}

function summaryRows(): string[] {
  return Array.from(queryTestId("org-sso-add-error-summary")?.querySelectorAll("li") ?? []).map(
    (li) => li.textContent ?? "",
  );
}

function expectRefusedField(testId: string): void {
  const control = controlByTestId(testId);
  const error = queryTestId(`${testId}-error`);
  expect(error?.getAttribute("role")).toBe("alert");
  expect(error?.textContent).toBe(REQUIRED_SENTENCE);
  expect(control.getAttribute("aria-invalid")).toBe("true");
  expect(control.getAttribute("aria-describedby")?.split(" ")).toContain(error?.id);
  expect(control.validationMessage).toBe("");
  expect(control.required).toBe(false);
  expect(control.closest("form")?.noValidate).toBe(true);
}

it.each([
  [
    "google",
    [
      ["org-sso-domain", jaOrg.sso.domainLabel],
      ["org-sso-client-id", jaOrg.sso.clientIdLabel],
      ["org-sso-client-secret", jaOrg.sso.clientSecretLabel],
    ],
  ],
  [
    "entra",
    [
      ["org-sso-domain", jaOrg.sso.domainLabel],
      ["org-sso-entra-tenant", jaOrg.sso.entraTenantLabel],
      ["org-sso-client-id", jaOrg.sso.clientIdLabel],
      ["org-sso-client-secret", jaOrg.sso.clientSecretLabel],
    ],
  ],
  [
    "saml",
    [
      ["org-sso-domain", jaOrg.sso.domainLabel],
      ["org-sso-metadata", jaOrg.sso.metadataLabel],
    ],
  ],
] as const)(
  "%s: blocks empty submission, focuses the labelled error summary and links invalid fields without native validation",
  async (type, fields) => {
    await mount();
    await click("org-sso-add-open");
    await selectProviderType(type);
    await click("org-sso-register");
    await flush();

    expect(received).toHaveLength(0);
    expect(queryTestId("org-sso-add-modal")).toBeTruthy();
    const summary = byTestId("org-sso-add-error-summary");
    expect(document.activeElement).toBe(summary);
    expect(summaryRows()).toEqual(fields.map(([, label]) => `${label}: ${REQUIRED_SENTENCE}`));
    for (const [testId] of fields) expectRefusedField(testId);
    expect(queryTestId("org-sso-add-error")).toBeNull();
    expect(queryTestId("org-sso-error")).toBeNull();

    // A change of type redraws the fields: the summary and the sentences go
    // with the old set, and nothing stale survives on the fields that remain.
    await selectProviderType(type === "saml" ? "google" : "saml");
    expect(queryTestId("org-sso-add-error-summary")).toBeNull();
    expect(queryTestId("org-sso-domain-error")).toBeNull();
    expect(controlByTestId("org-sso-domain").getAttribute("aria-invalid")).toBeNull();
  },
);

it("isolates the sole missing field in the summary and clears its error on input", async () => {
  await mount();
  await click("org-sso-add-open");
  await setInputValue(inputByTestId(document.body, "org-sso-domain"), "example.co.jp");
  await setInputValue(inputByTestId(document.body, "org-sso-client-id"), "new-client");
  await click("org-sso-register");
  await flush();

  expect(received).toHaveLength(0);
  expect(summaryRows()).toEqual([`${jaOrg.sso.clientSecretLabel}: ${REQUIRED_SENTENCE}`]);
  expect(queryTestId("org-sso-domain-error")).toBeNull();
  expect(queryTestId("org-sso-client-id-error")).toBeNull();
  expectRefusedField("org-sso-client-secret");

  await setInputValue(inputByTestId(document.body, "org-sso-client-secret"), "s");
  expect(queryTestId("org-sso-client-secret-error")).toBeNull();
});

it("maps field 400s to inline and summary errors and keeps other 400s in the dialog banner", async () => {
  await mount();
  await openAndFillAddModal();
  responses.push(data({ error: REQUIRED_SENTENCE, field: "clientSecret" }, { status: 400 }));
  await click("org-sso-register");
  await flush();

  expect(received).toHaveLength(1);
  expect(queryTestId("org-sso-add-modal")).toBeTruthy();
  expect(summaryRows()).toEqual([`${jaOrg.sso.clientSecretLabel}: ${REQUIRED_SENTENCE}`]);
  expect(queryTestId("org-sso-client-secret-error")?.textContent).toBe(REQUIRED_SENTENCE);
  expect(controlByTestId("org-sso-client-secret").getAttribute("aria-invalid")).toBe("true");
  expect(queryTestId("org-sso-domain-error")).toBeNull();
  expect(queryTestId("org-sso-add-error")).toBeNull();
  expect(queryTestId("org-sso-error")).toBeNull();

  // The value refusal keeps the banner: the field-less answer replaces the
  // field's sentence and the summary with the modal's band.
  responses.push(data({ error: "This domain is already registered." }, { status: 400 }));
  await click("org-sso-register");
  await flush();
  expect(byTestId("org-sso-add-error").textContent).toBe("This domain is already registered.");
  expect(queryTestId("org-sso-client-secret-error")).toBeNull();
  expect(queryTestId("org-sso-add-error-summary")).toBeNull();
});
