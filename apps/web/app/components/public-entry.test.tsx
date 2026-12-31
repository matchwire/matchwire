// @vitest-environment jsdom
import type { PublicEntryEvent, publicEntryPoint, WebFragmentProps } from "@matchwire/edition";
import { act, StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { usePublicEntry } from "./public-entry";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const received: PublicEntryEvent[] = [];
let unsubscribe: () => void;

function Fragment({ subscribe }: WebFragmentProps<typeof publicEntryPoint>) {
  useEffect(() => {
    unsubscribe = subscribe((event) => {
      received.push(event);
      if (event.event === "cta_click") throw new Error("observer failed");
    });
    return unsubscribe;
  }, [subscribe]);
  return null;
}

vi.mock("../edition-web-fragment-table", () => ({
  get editionWebFragmentComponents() {
    return { "public.entry": Fragment };
  },
}));

function Screen() {
  const entry = usePublicEntry("public");
  return (
    <>
      {entry.fragment}
      <a href="#destination" {...entry.link("consider")}>
        Choose
      </a>
    </>
  );
}

const container = document.createElement("div");
const i18n = jaTestInstance();
const root = createRoot(container);
function show() {
  act(() =>
    root.render(
      <StrictMode>
        <MemoryRouter initialEntries={["/public/jobs/example?query=private"]}>
          <I18nextProvider i18n={i18n}>
            <Screen />
          </I18nextProvider>
        </MemoryRouter>
      </StrictMode>,
    ),
  );
}

afterEach(() => {
  act(() => root.render(null));
  received.length = 0;
});

const view = {
  event: "page_view",
  surface: "app",
  language: "ja",
  page: "public-job",
  audience: "job",
  status: "public",
};
const choice = {
  event: "cta_click",
  page: "public-job",
  audience: "job",
  purpose: "consider",
  placement: "rail",
};
const pageshow = (persisted: boolean) =>
  window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted }));

it("counts a restored document again, but never an ordinary pageshow, a rerender or a departed page", () => {
  show();
  pageshow(false);
  show();
  expect(received).toStrictEqual([view]);
  pageshow(true);
  expect(received).toStrictEqual([view, view]);
  act(() => root.render(null));
  pageshow(true);
  expect(received).toStrictEqual([view, view]);
});

it("preserves link activation when the subscriber throws and stops delivering after cleanup", () => {
  show();
  const link = container.querySelector("a");
  if (!link) throw new Error("missing entrance");
  function press(type: string, button: number) {
    const event = new MouseEvent(type, { bubbles: true, cancelable: true, button });
    expect(link?.dispatchEvent(event)).toBe(true);
  }
  press("auxclick", 2);
  expect(received).toStrictEqual([view]);
  press("click", 0);
  expect(received).toStrictEqual([view, choice]);
  press("click", 0);
  expect(received).toStrictEqual([view, choice, choice]);
  press("auxclick", 1);
  expect(received).toStrictEqual([view, choice, choice, choice]);
  unsubscribe();
  press("click", 0);
  pageshow(true);
  expect(received).toStrictEqual([view, choice, choice, choice]);
});
