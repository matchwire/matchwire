// @vitest-environment jsdom
import { normalizeOccupationQuery } from "@matchwire/schema";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, type LoaderFunctionArgs } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { guardRead } from "../../lib/transport-failure";
import { shouldRevalidateTypedSuggestions } from "../../lib/typed-suggestion-revalidate";
import { loader as certificationsLoader } from "../../routes/api-certifications";
import { loader as companiesLoader } from "../../routes/api-companies";
import { loader as jobSkillsLoader } from "../../routes/api-job-skills";
import { loader as organizationsLoader } from "../../routes/api-organizations";
import { loader as skillsLoader } from "../../routes/api-skills";
import { thrownRouteError } from "../shell/route-error-test-fixture";
import { TermCombobox, type TermComboboxHit } from "./term-combobox";

/**
 * A text past the suggestion routes' ceiling, through the five real route
 * loaders (only the database and the session stand in) on a real router: the
 * route refuses such a `q` with a 400, the server's settled answer, which the
 * routes' `guardRead` hands to the page's boundary — so the field must never
 * send it, and the page with what was typed stays.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** Every query a route's search was asked, in order. */
const searched = vi.hoisted(() => ({
  queries: [] as string[],
  held: null as null | (() => void)[],
}));

vi.mock("@matchwire/db", () => {
  const search = async (_db: unknown, { query }: { query: string }) => {
    searched.queries.push(query);
    const waiting = searched.held;
    if (waiting !== null) await new Promise<void>((release) => waiting.push(release));
    return query.startsWith("ma") ? [{ id: "hit-1", name: "Matchwire Inc." }] : [];
  };
  return {
    getDb: () => ({}),
    searchOrganizations: search,
    searchCompanyTerms: search,
    searchCertTerms: search,
    searchJobSkillTerms: search,
    searchSkillTerms: search,
  };
});
vi.mock("../../session.server", () => ({
  getCandidateSession: async () => ({ personId: "person-1" }),
}));
vi.mock("../../staff-session.server", () => ({ getStaffSession: async () => null }));

type RouteLoader = (args: LoaderFunctionArgs) => Promise<unknown>;

/**
 * The route's loader as the browser meets it: a thrown `data(body, init)`
 * arrives from `serverLoader()` as a route error response, which `guardRead`
 * passes on to the boundary.
 */
function asServerLoader(loader: RouteLoader) {
  return (args: LoaderFunctionArgs) =>
    guardRead(async () => {
      try {
        return await loader(args);
      } catch (thrown) {
        const init = (thrown as { init?: { status?: number } }).init;
        if (typeof init?.status === "number") {
          throw await thrownRouteError((thrown as { data: unknown }).data, { status: init.status });
        }
        throw thrown;
      }
    });
}

const HITS = (data: unknown): TermComboboxHit[] =>
  ((data as { hits?: Array<{ id: string; name: string }> }).hits ?? []).map((hit) => ({
    id: hit.id,
    label: hit.name,
    matchTexts: [hit.name],
  }));

/** The five routes with the shape their own fields read them in. */
const ROUTES: Array<{
  path: string;
  loader: RouteLoader;
  mode: "single" | "multi";
  create: boolean;
}> = [
  { path: "/api/organizations", loader: organizationsLoader, mode: "single", create: true },
  { path: "/api/companies", loader: companiesLoader, mode: "single", create: false },
  { path: "/api/certifications", loader: certificationsLoader, mode: "multi", create: true },
  { path: "/api/job-skills", loader: jobSkillsLoader, mode: "multi", create: false },
  { path: "/api/skills", loader: skillsLoader, mode: "multi", create: true },
];

let container: HTMLElement;
let root: Root;

interface MountOptions {
  path: string;
  loader: RouteLoader;
  mode: "single" | "multi";
  create: boolean;
  createAfterSettle?: boolean;
  emptyNote?: string;
}

async function mount({ path, loader, mode, create, createAfterSettle, emptyNote }: MountOptions) {
  function Host() {
    const [value, setValue] = useState("");
    const [other, setOther] = useState("Unfinished text");
    return (
      <form>
        <input data-testid="other" value={other} onChange={(e) => setOther(e.target.value)} />
        <TermCombobox
          mode={mode}
          {...(mode === "single" ? { value, onValueChange: setValue } : {})}
          searchPath={path}
          parseHits={HITS}
          normalizeTerm={normalizeOccupationQuery}
          onPick={() => undefined}
          createLabel={create ? (text) => `Add ${text.slice(0, 4)}` : undefined}
          createAfterSettle={createAfterSettle}
          onCreate={() => undefined}
          emptyNote={emptyNote}
          ariaLabel="Suggestions"
          data-testid="term"
        />
      </form>
    );
  }
  const Stub = createRoutesStub([
    {
      path: "/page",
      Component: Host,
      ErrorBoundary: () => <p data-testid="boundary">Unexpected error.</p>,
    },
    { path, shouldRevalidate: shouldRevalidateTypedSuggestions, loader: asServerLoader(loader) },
  ]);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/page"]} />
      </I18nextProvider>,
    );
  });
}

beforeEach(() => {
  searched.queries = [];
  searched.held = null;
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

function input(): HTMLInputElement {
  const element = byTestId("term-input");
  if (element === null) throw new Error("term-input missing");
  return element as HTMLInputElement;
}

/** React's controlled inputs need the native setter + input event. */
async function type(value: string): Promise<void> {
  const element = input();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    element.focus();
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Real time past the 300ms debounce and the stubbed read. */
async function settle(ms = 600): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

// The spec's number (ADR-0153 SHORT), not the constant: a lowered ceiling must redden here.
const atCeiling = "€".repeat(256);
const pastCeiling = "a".repeat(257);

describe("skips overlong queries without leaving the page", () => {
  it.each(ROUTES)(
    "$path: fetches at the exact limit and shows no matches without fetching one character over",
    async (route) => {
      await mount(route);
      await type(atCeiling);
      await settle();
      expect(searched.queries).toEqual([atCeiling]);

      await type(pastCeiling);
      await settle();
      expect(byTestId("boundary")).toBeNull();
      expect(searched.queries).toEqual([atCeiling]);
      expect(input().value).toBe(pastCeiling);
      expect(document.activeElement).toBe(input());
      expect((byTestId("other") as HTMLInputElement).value).toBe("Unfinished text");
      expect(byTestId("term-option-0")).toBeNull();
      expect(byTestId("term-create") !== null).toBe(route.create);
      expect(byTestId("term-read-failed-note")).toBeNull();
    },
  );

  it("resumes fetching within the limit and ignores in-flight results while over the limit", async () => {
    const [organizations] = ROUTES;
    if (organizations === undefined) throw new Error("no route");
    await mount(organizations);
    searched.held = [];
    await type("ma");
    await settle(400);
    expect(searched.queries).toEqual(["ma"]);
    await type(`ma${pastCeiling}`);
    const waiting = searched.held ?? [];
    searched.held = null;
    await act(async () => {
      for (const release of waiting) release();
    });
    await settle();
    expect(byTestId("term-option-0")).toBeNull();
    expect(byTestId("term-create")).not.toBeNull();

    await type("ma");
    await settle();
    expect(searched.queries).toEqual(["ma", "ma"]);
    expect(byTestId("term-option-0")?.textContent).toContain("Matchwire Inc.");
    expect(byTestId("boundary")).toBeNull();
  });

  it("renders deferred rows or a no-match message without reporting a load failure", async () => {
    const [, , , jobSkills, skills] = ROUTES;
    if (jobSkills === undefined || skills === undefined) throw new Error("no route");
    await mount({ ...skills, createAfterSettle: true });
    await type(pastCeiling);
    expect(byTestId("term-create")).not.toBeNull();
    expect(byTestId("term-read-failed-note")).toBeNull();
    await act(async () => {
      root.unmount();
    });
    container.remove();

    await mount({ ...jobSkills, emptyNote: "No matching skills" });
    await type(pastCeiling);
    expect(byTestId("term-empty-note")?.textContent).toBe("No matching skills");
    expect(byTestId("term-read-failed-note")).toBeNull();
    expect(searched.queries).toEqual([]);
  });
});
