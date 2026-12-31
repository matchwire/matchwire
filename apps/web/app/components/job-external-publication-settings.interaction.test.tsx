// @vitest-environment jsdom
import { JOB_EXTERNAL_PUBLICATION_ITEM_IDS } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useFetcher, useLoaderData } from "react-router";
import { afterEach, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import jaJobs from "../locales/ja/jobs.json";
import { setInputValue } from "../testing/ime-interaction-test-utils";
import {
  JobExternalPublicationSettings,
  type JobExternalPublicationSettingsView,
} from "./job-external-publication-settings";

/**
 * The grant carries the posting version the editor's own save and publish
 * move (D-431): a grant pressed while one of them is in flight waits for its
 * answer and the page's re-read, wearing its in-flight face, then leaves once
 * with the version of that moment. The host stands in for the brief page: its
 * one fetcher is the editor's save, held by the test, whose answer moves the
 * loader's posting version.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const JOB_ID = "00000000-0000-4000-8000-000000000102";

let container: HTMLElement;
let root: Root;
let posts: Array<Record<string, unknown>>;
let postingVersion: number;
let heldSave: { promise: Promise<unknown>; resolve: (value: unknown) => void };
let permissionStatus: JobExternalPublicationSettingsView["permission"]["permissionStatus"];

function deferred(): { promise: Promise<unknown>; resolve: (value: unknown) => void } {
  let resolve!: (value: unknown) => void;
  const promise = new Promise<unknown>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function view(): JobExternalPublicationSettingsView {
  return {
    permission: {
      version: 0,
      permissionStatus,
      originalPublishedAt: null,
      validThrough: null,
    },
    readiness: {
      ready: true,
      items: JOB_EXTERNAL_PUBLICATION_ITEM_IDS.map((id) => ({ id, met: true })),
    },
    postingVersion,
    publishedAt: "2026-09-01T00:00:00.000Z",
    publicUrl: `https://app.matchwire.example/public/jobs/${JOB_ID}`,
  };
}

function Host() {
  const current = useLoaderData() as JobExternalPublicationSettingsView;
  const editor = useFetcher();
  const editorBusy = editor.state !== "idle";
  return (
    <>
      <button
        type="button"
        data-testid="editor-save"
        onClick={() => editor.submit({ intent: "save" }, { method: "post" })}
      >
        save
      </button>
      <JobExternalPublicationSettings
        jobId={JOB_ID}
        view={current}
        postingWrites={{ busy: editorBusy, isBusy: () => editorBusy }}
      />
    </>
  );
}

async function mount(
  status: JobExternalPublicationSettingsView["permission"]["permissionStatus"] = "not-permitted",
): Promise<void> {
  permissionStatus = status;
  posts = [];
  postingVersion = 3;
  heldSave = deferred();
  const router = createMemoryRouter(
    [
      {
        path: "/jobs/:jobId/brief",
        loader: () => view(),
        action: async ({ request }) => {
          const body = Object.fromEntries((await request.formData()).entries());
          posts.push(body);
          if (body.intent === "save") {
            await heldSave.promise;
            postingVersion += 1;
            return { ok: true };
          }
          return { ok: true, saved: "externalGranted", changed: true };
        },
        HydrateFallback: () => null,
        Component: Host,
      },
    ],
    { initialEntries: [`/jobs/${JOB_ID}/brief`] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
  await flush();
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function byTestId(testId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
}

async function setDate(testId: string, value: string): Promise<void> {
  const input = byTestId(testId) as HTMLInputElement;
  await setInputValue(input, value);
}

/** A press as the keyboard makes it: the hand holds the focus when it is pressed. */
async function press(hand: HTMLElement): Promise<void> {
  hand.focus();
  await act(async () => hand.click());
}

it("shows a spinner and waits for the saved job version before publishing once without a banner", async () => {
  // The paused face (permitted, the deadline passed): the grant form and the withdrawal both show.
  await mount("expired");
  await setDate("external-valid-through", "2027-12-01");
  await setDate("external-original-published-at", "2026-09-01");
  await act(async () => byTestId("editor-save").click());
  await flush();
  expect(posts).toHaveLength(1);

  const grant = byTestId("external-publish") as HTMLButtonElement;
  await press(grant);
  await flush();
  expect(posts).toHaveLength(1);
  expect(grant.getAttribute("aria-busy")).toBe("true");
  expect(document.activeElement).toBe(grant);
  expect((byTestId("external-withdraw-start") as HTMLButtonElement).disabled).toBe(true);

  // A date changed while the grant waits rides along.
  await setDate("external-valid-through", "2027-12-31");
  await act(async () => heldSave.resolve(undefined));
  await flush();
  await flush();
  expect(posts).toHaveLength(2);
  expect(posts[1]).toMatchObject({
    intent: "external-grant",
    expectedPostingVersion: "4",
    validThrough: "2027-12-31",
  });
  await flush();
  expect(container.querySelector("[data-testid='external-publication-error']")).toBeNull();
});

it("rejects missing publication dates inline immediately without sending after the job save", async () => {
  await mount();
  await act(async () => byTestId("editor-save").click());
  await flush();
  const grant = byTestId("external-publish") as HTMLButtonElement;
  await press(grant);
  await flush();
  expect(byTestId("external-valid-through-error").textContent).toContain(
    jaJobs.externalPublication.validThroughRequired,
  );
  expect(grant.getAttribute("aria-busy")).toBeNull();

  await act(async () => heldSave.resolve(undefined));
  await flush();
  await flush();
  expect(posts).toHaveLength(1);
  expect(posts[0]).toMatchObject({ intent: "save" });
});
