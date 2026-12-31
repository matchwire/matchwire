// @vitest-environment jsdom
import type {
  OnboardingStepEvent,
  onboardingStepsPoint,
  WebFragmentProps,
} from "@matchwire/edition";
import { act, StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, Link, Outlet, redirect, RouterProvider } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import {
  OnboardingSteps,
  useOnboardingEdits,
  useOnboardingLink,
  useOnboardingStep,
} from "./onboarding-steps";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const received: OnboardingStepEvent[] = [];
let unsubscribe: () => void;
function Fragment({ subscribe }: WebFragmentProps<typeof onboardingStepsPoint>) {
  useEffect(() => {
    unsubscribe = subscribe((event) => {
      received.push(event);
      if (event.event === "onboarding_step_exit") throw Error("observer failed");
    });
    return unsubscribe;
  }, [subscribe]);
  return null;
}
vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return { "onboarding.steps": Fragment };
  },
}));

const container = document.createElement("div");
const root = createRoot(container);
let router: ReturnType<typeof createMemoryRouter>;
let dirty = false;
function Profile() {
  useOnboardingStep("profile");
  useOnboardingEdits(() => dirty);
  const press = useOnboardingLink("profile", "skip", () => 3);
  return (
    <Link to="/conditions" onClick={press}>
      skip
    </Link>
  );
}
function Conditions() {
  useOnboardingStep("conditions");
  return null;
}
async function open(loader: () => Promise<unknown> = async () => null) {
  router = createMemoryRouter([
    {
      element: (
        <OnboardingSteps flow="candidate">
          <Outlet />
        </OnboardingSteps>
      ),
      children: [
        { path: "/", Component: Profile },
        { path: "conditions", Component: Conditions, loader },
        { path: "elsewhere", element: null },
      ],
    },
  ]);
  await act(async () =>
    root.render(
      <StrictMode>
        <RouterProvider router={router} />
      </StrictMode>,
    ),
  );
}
afterEach(() => {
  act(() => root.render(null));
  router.dispose();
  received.length = 0;
  dirty = false;
});
function deferred() {
  let resolve!: (value: null) => void;
  const promise = new Promise<null>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function press() {
  const link = container.querySelector("a");
  if (!link) throw Error("missing link");
  link.click();
}

const candidate = { realm: "candidate", flow: "candidate" };
const profile = { event: "onboarding_step_view", ...candidate, step: "profile" };
const conditions = { ...profile, step: "conditions" };
const exit = {
  ...candidate,
  event: "onboarding_step_exit",
  step: "profile",
  arrival: "conditions",
  action: "skip",
  version: 3,
};

it("counts each rendered page and document restoration once, without exits on history moves", async () => {
  await open();
  await act(() => router.navigate("/?settings=account"));
  await act(() => router.revalidate());
  window.dispatchEvent(new PageTransitionEvent("pageshow"));
  expect(received).toStrictEqual([profile]);
  window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  await act(async () => {
    press();
    press();
  });
  await act(() => router.navigate(-1));
  await act(() => router.navigate(1));
  expect(received).toStrictEqual([profile, profile, exit, conditions, profile, conditions]);
});

it("snapshots edits when pressed even if the editor settles before arrival", async () => {
  const load = deferred();
  await open(() => load.promise);
  dirty = true;
  await act(async () => press());
  dirty = false;
  expect(received).toStrictEqual([profile]);
  await act(async () => load.resolve(null));
  expect(received).toStrictEqual([profile, { ...exit, version: null }, conditions]);
});

it("does not associate an interrupted move with a direct navigation to the same step", async () => {
  const load = deferred();
  await open(() => load.promise);
  await act(async () => press());
  await act(async () => {
    const moving = router.navigate("/conditions");
    load.resolve(null);
    await moving;
  });
  expect(received).toStrictEqual([profile, conditions]);
});

it("discards an exit after a redirect even when it ends on the expected step", async () => {
  let first = true;
  await open(async () => {
    if (!first) return null;
    first = false;
    return redirect("/conditions?redirected");
  });
  await act(async () => press());
  expect(received).toStrictEqual([profile, conditions]);
});

it("stops observing when the subscriber leaves during the navigation", async () => {
  const load = deferred();
  await open(() => load.promise);
  await act(async () => press());
  unsubscribe();
  await act(async () => load.resolve(null));
  expect(received).toStrictEqual([profile]);
});
