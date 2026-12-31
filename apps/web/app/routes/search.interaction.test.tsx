// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { LANDING_STATE_KEY } from "../components/landing-focus";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/search";
import SearchPage from "./search";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const JOB_ID = "22222222-2222-4222-8222-222222222222";

const loaderData = {
  metaTitle: "Search — matchwire",
  q: "",
  tab: "browse" as const,
  page: 1,
  band: {
    occupations: [],
    locations: [],
    salaryRows: [],
    officeFrequency: null,
    employmentTypes: [],
    skills: [],
  },
  overridden: { occ: false, loc: false, sal: false, office: false, emp: false, skl: false },
  anyOverride: false,
  baselineTokens: { occ: [], loc: [], sal: [], office: [], emp: [], skl: [] },
  employmentOptions: [],
  count: { total: 1, newLast7Days: 0, byCurrency: [] },
  browse: {
    total: 1,
    rows: [
      {
        jobId: JOB_ID,
        orgName: "ACME",
        publishedAt: new Date(),
        facts: { title: "Backend Engineer", summary: null, published: true },
      },
    ],
    nextCursor: null,
  },
  interests: [],
  savedJobIds: [] as string[],
};

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Record<string, unknown>[];

function mount(overrides: Partial<typeof loaderData> = {}): void {
  received = [];
  const currentLoaderData = { ...loaderData, ...overrides };
  router = createMemoryRouter(
    [
      {
        path: "/search",
        element: (
          <>
            <SearchPage
              {...({ loaderData: currentLoaderData } as unknown as Route.ComponentProps)}
            />
            <Toaster />
          </>
        ),
        action: async ({ request }) => {
          const submission = Object.fromEntries((await request.formData()).entries());
          received.push(submission);
          return { ok: true as const };
        },
      },
      {
        // The star's write target: the job page's action (the one weak-verb writer, D-088(3)).
        path: "/search/:jobId",
        action: async ({ request, params }) => {
          const submission = Object.fromEntries((await request.formData()).entries());
          received.push({ ...submission, jobId: params.jobId });
          return { ok: true as const, verb: submission.kind as "saved" | "dismissed" };
        },
      },
    ],
    { initialEntries: ["/search"] },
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
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

const byTestId = (testId: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${testId}']`);

function toasts(): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-testid='toast']"));
}

/**
 * Let the star's write settle: the fetcher's action on `/search/:jobId` and
 * the revalidation behind it span several macrotasks, and the toast is the
 * last effect in that chain — so wait for it rather than for one tick.
 */
async function settle(done: () => boolean): Promise<void> {
  for (let tick = 0; tick < 20 && !done(); tick += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

describe("list card responses", () => {
  it("removes via fetcher without changing the URL and offers a toast undo that records saved again", async () => {
    mount({ savedJobIds: [JOB_ID] });
    await act(async () => {
      byTestId(`job-star-${JOB_ID}`)?.click();
    });
    await settle(() => toasts().length > 0);
    expect(router.state.location.pathname + router.state.location.search).toBe("/search");
    expect(received).toEqual([{ _action: "record-interest", kind: "dismissed", jobId: JOB_ID }]);
    expect(toasts().some((node) => node.textContent?.includes("気になるを外しました"))).toBe(true);
    const undo = container.querySelector<HTMLButtonElement>("[data-testid='toast-action']");
    expect(undo?.textContent).toBe("取り消す");
    await act(async () => {
      undo?.click();
    });
    await settle(() => received.length === 2);
    expect(received).toEqual([
      { _action: "record-interest", kind: "dismissed", jobId: JOB_ID },
      { _action: "record-interest", kind: "saved", jobId: JOB_ID },
    ]);
  });

  it("confirms a save without toast undo because removal is always available inline", async () => {
    mount();
    await act(async () => {
      byTestId(`job-star-${JOB_ID}`)?.click();
    });
    await settle(() => toasts().length > 0);
    expect(received).toEqual([{ _action: "record-interest", kind: "saved", jobId: JOB_ID }]);
    expect(toasts().some((node) => node.textContent?.includes("気になるに残しました"))).toBe(true);
    expect(container.querySelector("[data-testid='toast-action']")).toBeNull();
  });
});

describe("keyword search", () => {
  it("Enter submits the search form outside IME composition", async () => {
    mount();
    const input = byTestId("search-query") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, "TypeScript");
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          code: "Enter",
          bubbles: true,
          cancelable: true,
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(received).toContainEqual({ _action: "search", q: "TypeScript" });
  });
});

describe("remove a filter from the criteria row", () => {
  const lit = {
    band: { ...loaderData.band, skills: ["Go"], employmentTypes: ["FULL_TIME"] },
    overridden: { ...loaderData.overridden, emp: true, skl: true },
    anyOverride: true,
  } as unknown as Partial<typeof loaderData>;
  const landing = (): unknown =>
    (router.state.location.state as Record<string, unknown> | null)?.[LANDING_STATE_KEY];

  it("names the criteria row after its visible label and omits it from tab order and focus rings", () => {
    mount(lit);
    const row = byTestId("search-cond-row");
    expect(row?.getAttribute("role")).toBe("group");
    expect(row?.tabIndex).toBe(-1);
    expect(row?.className.split(" ")).toContain("outline-none");
    const lead = document.getElementById(row?.getAttribute("aria-labelledby") ?? "");
    expect(lead?.textContent).toBe("条件:");
    expect(row?.contains(lead)).toBe(true);
  });

  it("only focused keyboard activation passes a landing marker and criteria row target in URL replacement without scrolling", async () => {
    mount(lit);
    await act(async () => router.navigate("/search?emp=FULL_TIME&skl=Go"));
    const hand = byTestId("search-chip-remove-skl");
    hand?.focus();
    await act(async () => hand?.click());
    await settle(() => router.state.location.search === "?emp=FULL_TIME");
    expect(router.state.location.search).toBe("?emp=FULL_TIME");
    expect(landing()).toBe(byTestId("search-cond-row")?.id);
    expect(router.state.preventScrollReset).toBe(true);
  });

  it("pointer or unfocused activation passes no marker", async () => {
    mount(lit);
    await act(async () => router.navigate("/search?emp=FULL_TIME&skl=Go"));
    const skill = byTestId("search-chip-remove-skl");
    skill?.focus();
    await act(async () => {
      skill?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await settle(() => router.state.location.search === "?emp=FULL_TIME");
    expect(router.state.location.search).toBe("?emp=FULL_TIME");
    expect(landing()).toBeUndefined();

    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => byTestId("search-chip-remove-emp")?.click());
    await settle(() => router.state.location.search === "");
    expect(router.state.location.search).toBe("");
    expect(landing()).toBeUndefined();
  });
});

describe("reset the criteria row to preferences", () => {
  const lit = {
    band: { ...loaderData.band, skills: ["Go"], employmentTypes: ["FULL_TIME"] },
    overridden: { ...loaderData.overridden, emp: true, skl: true },
    anyOverride: true,
  } as unknown as Partial<typeof loaderData>;
  const landing = (): unknown =>
    (router.state.location.state as Record<string, unknown> | null)?.[LANDING_STATE_KEY];

  it("only focused keyboard activation passes a landing marker and criteria row target in URL replacement without scrolling", async () => {
    mount(lit);
    await act(async () => router.navigate("/search?emp=FULL_TIME&skl=Go"));
    const hand = byTestId("search-reset-overrides");
    hand?.focus();
    await act(async () => hand?.click());
    await settle(() => router.state.location.search === "");
    expect(router.state.location.search).toBe("");
    expect(landing()).toBe(byTestId("search-cond-row")?.id);
    expect(router.state.preventScrollReset).toBe(true);
  });

  it("pointer or unfocused activation passes no marker", async () => {
    mount(lit);
    await act(async () => router.navigate("/search?emp=FULL_TIME&skl=Go"));
    const hand = byTestId("search-reset-overrides");
    hand?.focus();
    await act(async () => {
      hand?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await settle(() => router.state.location.search === "");
    expect(router.state.location.search).toBe("");
    expect(landing()).toBeUndefined();

    await act(async () => router.navigate("/search?emp=FULL_TIME"));
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => byTestId("search-reset-overrides")?.click());
    await settle(() => router.state.location.search === "");
    expect(router.state.location.search).toBe("");
    expect(landing()).toBeUndefined();
  });
});

describe("clear the keyword from empty results", () => {
  const empty = { q: "zzz", search: { hits: [] } } as unknown as Partial<typeof loaderData>;
  const landing = (): unknown =>
    (router.state.location.state as Record<string, unknown> | null)?.[LANDING_STATE_KEY];
  const enter = (target: HTMLElement, init: KeyboardEventInit): void => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }),
    );
  };

  it("only focused keyboard activation carries the landing marker and keyword field target on URL replacement and preserves overrides", async () => {
    mount(empty);
    await act(async () => router.navigate("/search?q=zzz&emp=FULL_TIME"));
    const hand = byTestId("search-empty-clear-keyword");
    hand?.focus();
    await act(async () => hand?.click());
    await settle(() => router.state.location.search === "?emp=FULL_TIME");
    expect(router.state.location.search).toBe("?emp=FULL_TIME");
    expect(landing()).toBe(byTestId("search-query")?.id);
  });

  it("holding Enter does not resubmit search from the keyword field before release", async () => {
    mount(empty);
    await act(async () => router.navigate("/search?q=zzz"));
    const hand = byTestId("search-empty-clear-keyword");
    hand?.focus();
    await act(async () => hand?.click());
    await settle(() => router.state.location.search === "");
    const field = byTestId("search-query") as HTMLInputElement;
    field.focus();
    await act(async () => {
      enter(field, { repeat: true });
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(received).toEqual([]);
    await act(async () => {
      field.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
      enter(field, {});
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle(() => received.length > 0);
    expect(received.map((submission) => submission._action)).toEqual(["search"]);
  });

  it("pointer, unfocused or modified key activation passes no marker", async () => {
    mount(empty);
    await act(async () => router.navigate("/search?q=zzz"));
    const hand = byTestId("search-empty-clear-keyword");
    hand?.focus();
    await act(async () => {
      hand?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
    });
    await settle(() => router.state.location.search === "");
    expect(router.state.location.search).toBe("");
    expect(landing()).toBeUndefined();

    await act(async () => router.navigate("/search?q=zzz"));
    (document.activeElement as HTMLElement | null)?.blur();
    await act(async () => byTestId("search-empty-clear-keyword")?.click());
    await settle(() => router.state.location.search === "");
    expect(router.state.location.search).toBe("");
    expect(landing()).toBeUndefined();

    // A modified press (a new tab or window) stays the link's own: the page
    // never takes it over. The anchor's own listener cancels the default
    // before the page's handler runs, so only a takeover could still move
    // the URL — and jsdom is spared the document move it cannot make.
    await act(async () => router.navigate("/search?q=zzz"));
    const modified = byTestId("search-empty-clear-keyword");
    modified?.focus();
    for (const key of ["metaKey", "ctrlKey", "shiftKey", "altKey"] as const) {
      const press = new MouseEvent("click", { bubbles: true, cancelable: true, [key]: true });
      modified?.addEventListener("click", (event) => event.preventDefault(), { once: true });
      await act(async () => modified?.dispatchEvent(press));
      await settle(() => router.state.location.search !== "?q=zzz");
      expect(router.state.location.search, key).toBe("?q=zzz");
    }
  });
});
