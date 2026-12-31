// @vitest-environment jsdom
import type {
  PublicEntryEvent,
  publicEntryPoint,
  PublicJobReturnEvent,
  publicJobReturnPoint,
  WebFragmentProps,
} from "@matchwire/edition";
import { JOB_POSTING_VERSION, jobPostingSchema, publicJobPostingView } from "@matchwire/schema";
import { act, createContext, useContext, type ReactNode, StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import PublicJob from "../routes/public-job";
import SearchJob from "../routes/search-job";
import SignIn from "../routes/signin";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const received: PublicJobReturnEvent[] = [];
const choices: PublicEntryEvent[] = [];
function Return({ subscribe }: WebFragmentProps<typeof publicJobReturnPoint>) {
  useEffect(
    () =>
      subscribe((event) => {
        received.push(event);
        if (event.event === "selected") throw Error("failed");
        return new Promise<void>(() => {});
      }),
    [subscribe],
  );
  return null;
}
function Entry({ subscribe }: WebFragmentProps<typeof publicEntryPoint>) {
  useEffect(
    () =>
      subscribe((event) => {
        if (event.event === "cta_click") choices.push(event);
      }),
    [subscribe],
  );
  return null;
}
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return { "public-job.return": Return, "public.entry": Entry };
  },
}));

const jobId = "22222222-2222-4222-8222-222222222222";
const posting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Platform Engineer",
  description: "Build data infrastructure.",
  hiringOrganization: { name: "Acme Ltd." },
});
const {
  title,
  hiringOrganization: { name: organizationName },
} = posting;
const date = new Date().toISOString();
const model = {
  jobId,
  view: publicJobPostingView(posting),
  originalPublishedAt: date,
  postingUpdatedAt: date,
  validThrough: date,
};
const banner = { title, organizationName, jobId, publicHref: "/public", face: "public" };
const detail = {
  jobId,
  posting,
  publishedAt: date,
  mine: {},
  mutual: false,
  note: null,
  standing: null,
  outreachDraft: null,
  candidacy: null,
  companyIntro: null,
  frameProfile: {},
  otherJobs: [],
  threadId: null,
  from: { value: "search", backHref: "/search", carry: "" },
};
const container = document.createElement("div");
const root = createRoot(container);
const i18n = jaTestInstance();
const Screen = createContext<ReactNode>(null);
const Stub = createRoutesStub([{ path: "*", Component: () => useContext(Screen) }]);
function props<T>(loaderData: unknown): T {
  return { loaderData } as T;
}
function show(next: ReactNode) {
  act(() =>
    root.render(
      <StrictMode>
        <I18nextProvider i18n={i18n}>
          <Screen value={next}>
            <Stub />
          </Screen>
        </I18nextProvider>
      </StrictMode>,
    ),
  );
}
afterEach(() => {
  act(() => root.render(null));
  received.length = choices.length = 0;
  Reflect.deleteProperty(document, "prerendering");
});

function activate(testId: string, init: MouseEventInit = {}) {
  const link = container.querySelector<HTMLAnchorElement>(`[data-testid="${testId}"]`);
  if (!link) throw Error(testId);
  const event = new MouseEvent(init.button ? "auxclick" : "click", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  // Stop jsdom's document navigation only after React has handled the event.
  let cancelled = false;
  container.addEventListener(
    event.type,
    (e) => {
      cancelled = e.defaultPrevented;
      e.preventDefault();
    },
    { once: true },
  );
  link.dispatchEvent(event);
  expect(cancelled).toBe(false);
}

it("pairs only the four sign-in links with the public model and keeps the existing choices anonymous", () => {
  show(<PublicJob {...props<Parameters<typeof PublicJob>[0]>({ model, ctaHref: "/signin" })} />);
  activate("public-chrome-signin", { detail: 0 });
  activate("public-job-cta", { detail: 1 });
  activate("public-job-signin", { ctrlKey: true });
  activate("public-job-cta-mobile", { button: 1 });
  expect(received).toStrictEqual(Array(4).fill({ event: "selected", jobId }));
  const common = { event: "cta_click", audience: "job", page: "public-job" };
  expect(choices).toStrictEqual([
    { ...common, purpose: "login", placement: "header" },
    { ...common, purpose: "consider", placement: "rail" },
    { ...common, purpose: "login", placement: "rail" },
    { ...common, purpose: "consider", placement: "mobile" },
  ]);
  activate("public-chrome-home");
  activate("public-job-cta", { button: 2 });
  expect(received).toHaveLength(4);
});

it.each(["paused", "closed"])("does not start from a %s public face", async (face) => {
  show(
    <PublicJob {...props<Parameters<typeof PublicJob>[0]>({ face, title, organizationName })} />,
  );
  activate("public-chrome-signin");
  const browse = container.querySelector<HTMLElement>('[data-testid="public-job-face-browse"]');
  if (!browse) throw Error("missing browse link");
  await act(async () => browse.click());
  expect(received).toEqual([]);
});

it("uses only the validated continuation and leaves the sign-in form usable", () => {
  show(<SignIn {...props<Parameters<typeof SignIn>[0]>({ jobContinuation: null })} />);
  expect(received).toEqual([]);
  show(<SignIn {...props<Parameters<typeof SignIn>[0]>({ jobContinuation: banner })} />);
  expect(received).toStrictEqual([{ event: "signin", jobId }]);
  expect(
    container.querySelector<HTMLButtonElement>('[data-testid="signin-submit"]')?.disabled,
  ).toBe(false);
});

it.each(["posting", "paused", "closed"])(
  "reports a committed %s once after activation, never a panel",
  (face) => {
    show(
      <SearchJob {...props<Parameters<typeof SearchJob>[0]>({ realm: "candidate", view: null })} />,
    );
    Object.defineProperty(document, "prerendering", { value: true, configurable: true });
    const loaderData = face === "posting" ? detail : { face, jobId, title, organizationName };
    show(<SearchJob {...props<Parameters<typeof SearchJob>[0]>(loaderData)} />);
    expect(received).toEqual([]);
    Reflect.deleteProperty(document, "prerendering");
    document.dispatchEvent(new Event("prerenderingchange"));
    show(<SearchJob {...props<Parameters<typeof SearchJob>[0]>({ ...loaderData })} />);
    expect(received).toStrictEqual([{ event: "detail", jobId, face }]);
  },
);

it("discards an abandoned prerender", () => {
  Object.defineProperty(document, "prerendering", { value: true, configurable: true });
  show(<SearchJob {...props<Parameters<typeof SearchJob>[0]>(detail)} />);
  show(null);
  document.dispatchEvent(new Event("prerenderingchange"));
  expect(received).toEqual([]);
});
