import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, RouterContextProvider } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { JobContinuation } from "../auth/job-continuation.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { jaTestInstance } from "../i18n/test-instance";
import { classesByTestId } from "../testing/tag-classes";
import { getCandidateSession } from "../session.server";
import { newWelcomeClaim, welcomeClaimCookie } from "../auth/welcome-claim.server";
import type { Route as WelcomeRoute } from "./+types/welcome";
import Welcome, { loader } from "./welcome";

/**
 * The explicit new-account landing (ADR-0161): DB-free — the session module
 * is mocked so the loader gate and the surface's SSR contract are pinned
 * without better-auth. The echoed address comes from the SESSION alone (a
 * URL parameter must never be able to plant it), the one solid action
 * restores the sanitized deep link, and the "this wasn't me" exits are the
 * quiet signout form (design rule 8's allowlisted exception) plus the
 * deletion deep link into the settings data tab.
 */

vi.mock("../session.server", () => ({ getCandidateSession: vi.fn() }));
vi.mock("../auth/welcome-claim.server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../auth/welcome-claim.server")>()),
  consumeWelcomeClaim: vi.fn(async () => true),
}));
// The job context (D-082) is a DB read; here it answers nothing, so the
// redirect branches and the first render are pinned DB-free as before.
vi.mock("../auth/job-continuation.server", () => ({
  jobContinuationFor: vi.fn(async () => null),
}));

const sessionMock = vi.mocked(getCandidateSession);

beforeEach(() => {
  sessionMock.mockReset();
});

type LoaderResult = Awaited<ReturnType<typeof loader>>;

/** Run the loader under the i18n middleware; a thrown redirect is returned. */
async function runLoader(url: string, cookie?: string): Promise<LoaderResult | Response> {
  const request = new Request(url, {
    headers: { "accept-language": "en", ...(cookie === undefined ? {} : { cookie }) },
  });
  const context = new RouterContextProvider();
  let result: LoaderResult | Response | undefined;
  await i18nextMiddleware({ request, context, params: {} } as never, async () => {
    try {
      result = await loader({ request, context, params: {} } as unknown as Parameters<
        typeof loader
      >[0]);
    } catch (thrown) {
      if (!(thrown instanceof Response)) throw thrown;
      result = thrown;
    }
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader produced no result");
  return result;
}

describe("/welcome loader gate", () => {
  it("redirects to /signin without a session because the page has no standalone deep link", async () => {
    sessionMock.mockResolvedValue(null);
    const result = await runLoader("http://localhost/welcome");
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).status).toBe(302);
    expect((result as Response).headers.get("location")).toBe("/signin");
  });

  it("direct visits with an existing session redirect home (/) without claiming account creation", async () => {
    sessionMock.mockResolvedValue({
      personId: "00000000-0000-4000-8000-000000000001",
      email: "opened@example.com",
    });
    const result = await runLoader("http://localhost/welcome");
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).headers.get("location")).toBe("/");
  });

  it("claims bound to account creation time open welcome across browsers and preserve returnTo on consumption", async () => {
    const claim = newWelcomeClaim(new Date(Date.now() - 1_000));
    sessionMock.mockResolvedValue({
      personId: "00000000-0000-4000-8000-000000000001",
      email: "opened@example.com",
      createdAt: new Date(),
    });
    const result = await runLoader(
      `http://localhost/welcome?claim=${claim}&returnTo=${encodeURIComponent("/decisions?tab=log")}`,
    );
    expect(result).not.toBeInstanceOf(Response);
    const wrapped = result as unknown as {
      data: { email: string; continueTo: string; metaTitle: string; jobContinuation: unknown };
      init: ResponseInit;
    };
    expect(wrapped.data.email).toBe("opened@example.com");
    expect(wrapped.data.metaTitle).toBe("Account created — matchwire");
    expect(wrapped.data.continueTo).toBe("/decisions?tab=log");
    expect(wrapped.data.jobContinuation).toBeNull();
    expect(new Headers(wrapped.init.headers).get("set-cookie")).toContain("mw_welcome_claim=");
  });

  it("existing accounts cannot claim creation with a valid post-send claim and consumed claims cannot be reused, both redirect to the carried returnTo", async () => {
    const issued = new Date();
    const claim = newWelcomeClaim(issued);
    const returnTo = encodeURIComponent("/search/00000000-0000-4000-8000-0000000000ab");
    sessionMock.mockResolvedValue({
      personId: "00000000-0000-4000-8000-000000000001",
      email: "opened@example.com",
      createdAt: new Date(issued.getTime() - 60_000),
    });
    const existing = await runLoader(
      `http://localhost/welcome?claim=${claim}&returnTo=${returnTo}`,
    );
    expect(existing).toBeInstanceOf(Response);
    expect((existing as Response).headers.get("location")).toBe(
      "/search/00000000-0000-4000-8000-0000000000ab",
    );

    sessionMock.mockResolvedValue({
      personId: "00000000-0000-4000-8000-000000000001",
      email: "opened@example.com",
      createdAt: new Date(issued.getTime() + 1),
    });
    const consumed = (await welcomeClaimCookie.serialize(claim)).split(";")[0];
    const replay = await runLoader(
      `http://localhost/welcome?claim=${claim}&returnTo=${returnTo}`,
      consumed,
    );
    expect(replay).toBeInstanceOf(Response);
    expect((replay as Response).headers.get("location")).toBe(
      "/search/00000000-0000-4000-8000-0000000000ab",
    );
    // Without a deep link, and with a foreign-realm one, the fallback stays the home (`/`).
    const bare = await runLoader(`http://localhost/welcome?claim=${claim}`, consumed);
    expect((bare as Response).headers.get("location")).toBe("/");
    const foreign = await runLoader(
      `http://localhost/welcome?claim=${claim}&returnTo=${encodeURIComponent("/org/jobs")}`,
      consumed,
    );
    expect((foreign as Response).headers.get("location")).toBe("/");
  });

  it("tampered signed claims redirect home (/) or to returnTo without claiming account creation", async () => {
    sessionMock.mockResolvedValue({
      personId: "00000000-0000-4000-8000-000000000001",
      email: "opened@example.com",
    });
    const claim = `${newWelcomeClaim()}x`;
    const result = await runLoader(`http://localhost/welcome?claim=${claim}`);
    expect(result).toBeInstanceOf(Response);
    expect((result as Response).headers.get("location")).toBe("/");
    const carried = await runLoader(
      `http://localhost/welcome?claim=${claim}&returnTo=${encodeURIComponent("/search/x")}`,
    );
    expect((carried as Response).headers.get("location")).toBe("/search/x");
  });

  it("unauthenticated deep links preserve valid returnTo through /signin and drop invalid values", async () => {
    sessionMock.mockResolvedValue(null);
    const claim = newWelcomeClaim();
    const carried = await runLoader(
      `http://localhost/welcome?claim=${claim}&returnTo=${encodeURIComponent("/search/x")}`,
    );
    expect(carried).toBeInstanceOf(Response);
    expect((carried as Response).status).toBe(302);
    expect((carried as Response).headers.get("location")).toBe("/signin?returnTo=%2Fsearch%2Fx");
    for (const returnTo of ["//evil.example", "/org/jobs", "https://evil.example/search"]) {
      const refused = await runLoader(
        `http://localhost/welcome?claim=${claim}&returnTo=${encodeURIComponent(returnTo)}`,
      );
      expect((refused as Response).headers.get("location")).toBe("/signin");
    }
  });
});

const JOB_ID = "00000000-0000-4000-8000-0000000000ab";

const BASE_DATA = {
  email: "opened@example.com",
  continueTo: "/profile",
  metaTitle: "Account created — matchwire",
  jobContinuation: null as null | JobContinuation,
};

const continuation = (face: "public" | "closed" | "paused") => ({
  jobId: JOB_ID,
  face,
  title: "Platform Engineer",
  organizationName: "VRT Discovery Ltd.",
  publicHref: `/public/jobs/${JOB_ID}`,
});

function renderWelcome(overrides: Partial<typeof BASE_DATA> = {}): string {
  const loaderData = { ...BASE_DATA, ...overrides };
  const Stub = createRoutesStub([
    {
      path: "/welcome",
      Component: () => <Welcome {...({ loaderData } as unknown as WelcomeRoute.ComponentProps)} />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/welcome"]} />
    </I18nextProvider>,
  );
}

function expectContinueRestoresDeepLink(markup: string) {
  const continueTag = markup.match(/<a[^>]*data-testid="welcome-continue"[^>]*>/);
  expect(continueTag?.[0]).toContain('href="/decisions?tab=log"');
  expect(continueTag?.[0]).toContain("bg-wire-solid");
}

describe("/welcome SSR confirms creation and offers exits", () => {
  it("renders a Banner with the session email, an explanation and a solid continue button", () => {
    const markup = renderWelcome({ continueTo: "/decisions?tab=log" });
    expect(markup).toContain('data-testid="welcome-created"');
    expect(markup).toContain("opened@example.comで新規アカウントを作成しました。");
    expect(markup).toContain(
      "このアドレスではじめてメールリンクが開かれたため、アカウントを新規作成しました。",
    );
    // The one solid action restores the sanitized deep link.
    expectContinueRestoresDeepLink(markup);
  });

  it("quiet exit paragraph includes a POST /signout form and deletion link to the settings data tab", () => {
    const markup = renderWelcome();
    // The locale switcher carries its own hidden form — scope to the exit
    // form fragment (the one holding the signout button).
    const signoutForm = markup
      .split("<form")
      .find((fragment) => fragment.includes("welcome-signout"));
    expect(signoutForm).toContain('action="/signout"');
    expect(signoutForm).toContain('method="post"');
    expect(markup).toContain("お心当たりがない場合");
    expect(markup).toContain('data-testid="welcome-signout"');
    expect(markup).toContain("サインアウトする");
    const deleteTag = markup.match(/<a[^>]*data-testid="welcome-delete"[^>]*>/);
    // The candidate-owned deep link names its realm.
    expect(deleteTag?.[0]).toContain('href="/?settings=data"');
    expect(markup).toContain("アカウントを削除する");
  });

  it("uses no amber tokens and displays the email only in the confirmation", () => {
    const markup = renderWelcome();
    expect(markup).not.toContain("amber");
    // Exactly one echo — the Banner's; no hidden input or link re-carries it.
    expect(markup.split("opened@example.com").length - 1).toBe(1);
  });
});

describe("/welcome job context — replacement lead and back link (D-082)", () => {
  const LEAD = "このアドレスではじめてメールリンクが開かれたため、アカウントを新規作成しました。";
  const JOB_LEAD = "続けると、この求人の詳細が開きます。";

  it("public job continuation replaces the lead with job copy and shows a context banner and back link while preserving other copy and exits", () => {
    const markup = renderWelcome({
      continueTo: `/search/${JOB_ID}`,
      jobContinuation: continuation("public"),
    });
    const visibleText = markup.replace(/<[^>]*>/g, "");
    expect(visibleText).toContain(JOB_LEAD);
    expect(visibleText).not.toContain(LEAD);
    expect(markup).toContain('data-testid="job-continuation-context"');
    expect(visibleText).toContain("この求人の続きへ");
    expect(visibleText).toContain("Platform Engineer");
    const backTag = markup.match(/<a[^>]*data-testid="job-continuation-back"[^>]*>/);
    expect(backTag?.[0]).toContain(`href="/public/jobs/${JOB_ID}"`);
    // ADR-0161's exits and the one solid continue stay exactly as they are.
    expect(markup).toContain("このまま続ける");
    expect(markup).toContain('data-testid="welcome-signout"');
    expect(markup).toContain('data-testid="welcome-delete"');
    const continueTag = markup.match(/<a[^>]*data-testid="welcome-continue"[^>]*>/);
    expect(continueTag?.[0]).toContain(`href="/search/${JOB_ID}"`);
    expect(markup).not.toContain("amber");
  });

  it("null keeps the original lead without context and closed adds only a back link", () => {
    const none = renderWelcome();
    expect(none).toContain(LEAD);
    expect(none).not.toContain("job-continuation-context");
    expect(none).not.toContain("job-continuation-back");
    const closed = renderWelcome({ jobContinuation: continuation("closed") });
    expect(closed).toContain(LEAD);
    expect(closed).not.toContain(JOB_LEAD);
    expect(closed).not.toContain("job-continuation-context");
    expect(closed).toContain('data-testid="job-continuation-back"');
  });
});

describe("/welcome quiet exits keep muted styling with 44×44 coarse pointer targets", () => {
  it.each(["welcome-signout", "welcome-delete"])("%s", (testId) => {
    const classes = classesByTestId(renderWelcome(), testId);
    expect(classes).toEqual(
      expect.arrayContaining(["coarse-hit-target", "inline-flex", "text-fg-muted", "underline"]),
    );
    expect(classes).not.toContain("inline-link");
  });
});
