// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { thrownRouteError } from "../components/shell/route-error-test-fixture";
import { jaTestInstance } from "../i18n/test-instance";
import { clearLastSend, guardTransport, readLastSend } from "../lib/transport-failure";
import type { Route } from "./+types/public-job";
import { ErrorBoundary, type PublicJobStatedBody } from "./public-job";

/**
 * The public page's boundary draws two faces of its own beside the shared
 * route-error content, and each takes the page's place like any error screen:
 * a cut-off send recorded before is forgotten once the face is up (D-248).
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  clearLastSend();
});

async function cutOffSend(): Promise<void> {
  await guardTransport(async () => {
    throw new TypeError("Failed to fetch");
  });
  expect(readLastSend()).not.toBeNull();
}

async function drawBoundary(error: unknown): Promise<void> {
  const Stub = createRoutesStub([
    {
      path: "/public/jobs/:jobId",
      Component: () => <ErrorBoundary {...({ error } as unknown as Route.ErrorBoundaryProps)} />,
    },
  ]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/public/jobs/00000000-0000-4000-8000-000000000101"]} />
      </I18nextProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("the public job page's own error faces forget a cut-off send", () => {
  it("the 404 face", async () => {
    await cutOffSend();
    await drawBoundary(await thrownRouteError(null, { status: 404 }));
    expect(container.querySelector("[data-testid='public-job-not-found']")).not.toBeNull();
    expect(readLastSend()).toBeNull();
  });

  it("the 410 closed face", async () => {
    const body: PublicJobStatedBody = {
      face: "closed",
      title: "Product Engineer",
      organizationName: "VRT Ltd.",
      documentTitle: "Closed | matchwire",
    };
    await cutOffSend();
    await drawBoundary(await thrownRouteError(body, { status: 410 }));
    expect(container.querySelector("[data-testid='public-job-closed']")).not.toBeNull();
    expect(readLastSend()).toBeNull();
  });

  it("the shared content for anything else", async () => {
    await cutOffSend();
    await drawBoundary(await thrownRouteError(null, { status: 503 }));
    expect(container.textContent).toContain("ページを読み込めませんでした");
    expect(readLastSend()).toBeNull();
  });
});
