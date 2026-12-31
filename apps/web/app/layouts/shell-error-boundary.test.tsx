import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { thrownRouteError } from "../components/shell/route-error-test-fixture";
import { jaTestInstance } from "../i18n/test-instance";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { meta as rootMeta } from "../root";
import { meta as messageThreadMeta } from "../routes/message-thread";
import {
  ErrorBoundary as CandidateShellErrorBoundary,
  meta as candidateShellMeta,
} from "./candidate-shell";
import { ErrorBoundary as StaffShellErrorBoundary, meta as staffShellMeta } from "./staff-shell";

vi.mock("@sentry/react-router", () => ({ captureException: vi.fn() }));

const STAFF_SHELL = {
  shell: {
    email: "staff@example.com",
    orgName: "Example Corp",
    isAdmin: false,
    isEvaluator: false,
    editionNavItems: [],
    decisionCount: 2,
    onboarded: true,
  },
};
const CANDIDATE_SHELL = { shell: { name: "HanaSmith" } };

function backHomeHref(html: string): string | undefined {
  const tag = html
    .split("<a ")
    .slice(1)
    .find((segment) => segment.slice(0, segment.indexOf("</a>")).includes("ホームへ戻る"));
  return tag === undefined ? undefined : /href="([^"]*)"/.exec(tag)?.[1];
}

/**
 * Reproduce a child-loader throw landing at the nearest shell boundary using `createRoutesStub` hydrationData.
 * Errors attach to the boundary route id, matching the router's `findNearestBoundary`. Omitting `loaderData`
 * represents the shell loader itself failing and exercises degraded rendering.
 */
function renderShellBoundary(options: {
  ErrorBoundary: typeof StaffShellErrorBoundary | typeof CandidateShellErrorBoundary;
  error: unknown;
  loaderData?: Record<string, unknown>;
}): string {
  const Stub = createRoutesStub([
    {
      id: "shell",
      path: "/",
      loader: () => null,
      ErrorBoundary: options.ErrorBoundary,
      children: [{ id: "child", path: "page", Component: () => null }],
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub
        initialEntries={["/page"]}
        hydrationData={{
          loaderData: options.loaderData === undefined ? {} : { shell: options.loaderData },
          errors: { shell: options.error },
        }}
      />
    </I18nextProvider>,
  );
}

describe("staff-shell ErrorBoundary", () => {
  it("shows a child loader's 404 message inside the shell", async () => {
    const error = await thrownRouteError("Candidate not found (test)", {
      status: 404,
    });
    const html = renderShellBoundary({
      ErrorBoundary: StaffShellErrorBoundary,
      error,
      loaderData: STAFF_SHELL,
    });
    expect(html).toContain("Candidate not found (test)");
    expect(html).not.toContain("The requested page could not be found.");
    // Shell chrome (header and navigation) remains available.
    expect(html).toContain('data-testid="shell-header"');
    expect(html).toContain('data-testid="shell-nav"');
  });

  it("shows error.data for thrown 400 responses", async () => {
    const error = await thrownRouteError("Invalid search criteria (test)", { status: 400 });
    const html = renderShellBoundary({
      ErrorBoundary: StaffShellErrorBoundary,
      error,
      loaderData: STAFF_SHELL,
    });
    expect(html).toContain("Invalid search criteria (test)");
    expect(html).toContain('data-testid="shell-header"');
    expect(backHomeHref(html)).toBe("/org");
    expect(html).not.toContain('href="/"');
  });

  it("renders safely without AppShell when shell loaderData is missing", async () => {
    const error = await thrownRouteError("Not found (test)", { status: 404 });
    const html = renderShellBoundary({ ErrorBoundary: StaffShellErrorBoundary, error });
    expect(html).toContain("Not found (test)");
    expect(html).not.toContain('data-testid="shell-header"');
  });
});

function expectCandidateWayHome(html: string) {
  expect(backHomeHref(html)).toBe(CANDIDATE_HOME_HREF);
  expect(CANDIDATE_HOME_HREF).toBe("/");
  expect(html).not.toContain("realm=candidate");
}

describe("candidate-shell ErrorBoundary", () => {
  it("shows a child loader's 404 message inside the shell", async () => {
    const error = await thrownRouteError("Conversation not found (test)", {
      status: 404,
    });
    const html = renderShellBoundary({
      ErrorBoundary: CandidateShellErrorBoundary,
      error,
      loaderData: CANDIDATE_SHELL,
    });
    expect(html).toContain("Conversation not found (test)");
    expect(html).toContain('data-testid="shell-header"');
    expectCandidateWayHome(html);
  });

  it("renders safely without AppShell when shell loaderData is missing", async () => {
    const error = await thrownRouteError("Not found (test)", { status: 404 });
    const html = renderShellBoundary({ ErrorBoundary: CandidateShellErrorBoundary, error });
    expect(html).toContain("Not found (test)");
    expect(html).not.toContain('data-testid="shell-header"');
    // The degraded arm is still the candidate shell's — same pinned home.
    expect(backHomeHref(html)).toBe(CANDIDATE_HOME_HREF);
  });
});

describe.each([
  { realm: "staff", meta: staffShellMeta, shell: STAFF_SHELL },
  { realm: "candidate", meta: candidateShellMeta, shell: CANDIDATE_SHELL },
])("$realm-shell meta — the error faces' tab titles", ({ meta, shell }) => {
  const errorTitles = {
    notFound: "見つかりません — matchwire",
    forbidden: "権限がありません — matchwire",
    failed: "エラー — matchwire",
  };
  // `never` satisfies both shells' generated `MetaArgs` at once; the test
  // hands the loose shapes `<Meta>` really passes.
  const titleOf = (args: { loaderData?: unknown; error?: unknown }) => meta(args as never);

  it("a child's thrown 404 / 403 / 5xx and a non-route error each name their face", async () => {
    const loaderData = { ...shell, errorTitles };
    expect(titleOf({ loaderData, error: await thrownRouteError("x", { status: 404 }) })).toEqual([
      { title: "見つかりません — matchwire" },
    ]);
    expect(titleOf({ loaderData, error: await thrownRouteError("x", { status: 403 }) })).toEqual([
      { title: "権限がありません — matchwire" },
    ]);
    expect(titleOf({ loaderData, error: await thrownRouteError(null, { status: 500 }) })).toEqual([
      { title: "エラー — matchwire" },
    ]);
    expect(titleOf({ loaderData, error: await thrownRouteError("x", { status: 400 }) })).toEqual([
      { title: "エラー — matchwire" },
    ]);
    expect(titleOf({ loaderData, error: new Error("boom") })).toEqual([
      { title: "エラー — matchwire" },
    ]);
  });

  it("without an error, or without the layout's own data, the bare product name", async () => {
    // `<Meta>` passes `error: null` when nothing was thrown — the shape a
    // child without its own `meta` meets.
    expect(titleOf({ loaderData: { ...shell, errorTitles }, error: null })).toEqual([
      { title: "matchwire" },
    ]);
    expect(titleOf({ loaderData: { ...shell, errorTitles } })).toEqual([{ title: "matchwire" }]);
    expect(titleOf({ error: await thrownRouteError("x", { status: 404 }) })).toEqual([
      { title: "matchwire" },
    ]);
  });
});

const ERROR_TITLES = {
  notFound: "見つかりません — matchwire",
  forbidden: "権限がありません — matchwire",
  failed: "エラー — matchwire",
};

describe("root meta — the error faces' tab titles outside the shells", () => {
  const titleOf = (args: { loaderData?: unknown; error?: unknown }) => rootMeta(args as never);
  const loaderData = { errorTitles: ERROR_TITLES };

  it("a thrown 404 / 403 / 5xx and a non-route error each name their face", async () => {
    expect(titleOf({ loaderData, error: await thrownRouteError(null, { status: 404 }) })).toEqual([
      { title: "見つかりません — matchwire" },
    ]);
    expect(titleOf({ loaderData, error: await thrownRouteError("x", { status: 403 }) })).toEqual([
      { title: "権限がありません — matchwire" },
    ]);
    expect(titleOf({ loaderData, error: await thrownRouteError(null, { status: 500 }) })).toEqual([
      { title: "エラー — matchwire" },
    ]);
    expect(titleOf({ loaderData, error: new Error("boom") })).toEqual([
      { title: "エラー — matchwire" },
    ]);
  });

  it("its own loader's failure keeps the bare product name", async () => {
    expect(titleOf({ error: await thrownRouteError(null, { status: 404 }) })).toEqual([
      { title: "matchwire" },
    ]);
  });

  it("without an error it names nothing, so a child without `meta` keeps the title it has", () => {
    expect(titleOf({ loaderData, error: null })).toEqual([]);
    expect(titleOf({ loaderData })).toEqual([]);
  });
});

// The right pane's own boundary: the title is the staff shell's for the same error.
describe("message-thread meta — the pane's error face names itself as the shell's do", () => {
  const titleOf = (args: { loaderData?: unknown; error?: unknown; matches?: unknown[] }) =>
    messageThreadMeta({ matches: [], ...args } as never);
  const matches = [
    { id: "root", loaderData: { errorTitles: { ...ERROR_TITLES, notFound: "root's" } } },
    { id: "layouts/staff-shell", loaderData: { ...STAFF_SHELL, errorTitles: ERROR_TITLES } },
    { id: "routes/messages", loaderData: {} },
    // The throwing route's own match: `<Meta>` hands it without data.
    { id: "routes/message-thread", loaderData: undefined },
  ];

  it("a missing thread's 404, the participant gate's 403 and a failure read the shell's titles", async () => {
    expect(titleOf({ matches, error: await thrownRouteError("x", { status: 404 }) })).toEqual([
      { title: "見つかりません — matchwire" },
    ]);
    expect(titleOf({ matches, error: await thrownRouteError("x", { status: 403 }) })).toEqual([
      { title: "権限がありません — matchwire" },
    ]);
    expect(titleOf({ matches, error: new Error("boom") })).toEqual([
      { title: "エラー — matchwire" },
    ]);
  });

  it("without the shell's data in the matches, the bare product name", async () => {
    expect(titleOf({ matches: [], error: await thrownRouteError("x", { status: 404 }) })).toEqual([
      { title: "matchwire" },
    ]);
  });

  it("an opened thread keeps its own title", () => {
    expect(
      titleOf({ matches, loaderData: { metaTitle: "Messages — matchwire" }, error: null }),
    ).toEqual([{ title: "Messages — matchwire" }]);
  });
});
