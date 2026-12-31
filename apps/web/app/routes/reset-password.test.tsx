import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { classesByTestId, STANDALONE_LINK_BOX } from "../testing/tag-classes";
import type { Route as ResetRoute } from "./+types/reset-password";
import ResetPassword from "./reset-password";

const BASE_DATA = {
  metaTitle: "Password reset — matchwire",
  token: null as string | null,
  invalidToken: false,
};

function renderReset(
  flags: Partial<typeof BASE_DATA>,
  path = "/reset-password",
  actionData?: unknown,
): string {
  const loaderData = { ...BASE_DATA, ...flags };
  const Stub = createRoutesStub([
    {
      path: "/reset-password",
      Component: () => (
        <ResetPassword {...({ loaderData, actionData } as unknown as ResetRoute.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={[path]} />
    </I18nextProvider>,
  );
}

const INVALID_COPY =
  "再設定リンクが無効か期限切れです。もう一度リンクの送信からやり直してください。";

describe("invalid tokens show an explanation and a fresh request form", () => {
  it("?error=INVALID_TOKEN shows a banner, request form and underlined wire-text backToSignin without password fields", () => {
    const markup = renderReset({ invalidToken: true }, "/reset-password?error=INVALID_TOKEN");
    expect(markup).toContain('data-testid="reset-error"');
    expect(markup).toContain(INVALID_COPY);
    expect(markup).toContain('data-testid="reset-email"');
    expect(markup).toContain('data-testid="reset-request-submit"');
    const backLink = markup.match(/<a[^>]*data-testid="reset-back-to-signin"[^>]*>/);
    expect(backLink).not.toBeNull();
    expect(classesByTestId(markup, "reset-back-to-signin")).toEqual(
      expect.arrayContaining([...STANDALONE_LINK_BOX]),
    );
    expect(backLink?.[0]).toContain('href="/signin"');
    expect(markup).not.toContain("reset-new-password");
    expect(markup).not.toContain("reset-submit");
    // The raw code never renders (visible copy only; the URL echoes into
    // form action attributes).
    const visibleText = markup.replace(/<[^>]*>/g, "");
    expect(visibleText).not.toContain("INVALID_TOKEN");
  });

  it("invalidToken from a rejected POST also shows the request form even with a token query", () => {
    const markup = renderReset({ token: "still-in-url" }, "/reset-password?token=still-in-url", {
      invalidToken: true,
    });
    expect(markup).toContain(INVALID_COPY);
    expect(markup).toContain('data-testid="reset-email"');
    expect(markup).not.toContain("reset-new-password");
  });

  it("backToSignin preserves returnTo", () => {
    const markup = renderReset(
      { invalidToken: true },
      `/reset-password?error=INVALID_TOKEN&returnTo=${encodeURIComponent("/decisions?tab=log")}`,
    );
    const backLink = markup.match(/<a[^>]*data-testid="reset-back-to-signin"[^>]*>/);
    expect(backLink?.[0]).toContain(
      `href="/signin?returnTo=${encodeURIComponent("/decisions?tab=log").replaceAll("&", "&amp;")}"`,
    );
  });
});

describe("SendCompletion renders the sent request independently", () => {
  const SENT = { resetRequestSent: true, sentTo: "typed@example.com" };

  it("shows send-completion-* and hides the request form when actionData includes sentTo", () => {
    const markup = renderReset({}, "/reset-password", SENT);
    expect(markup).toContain('data-testid="send-completion"');
    expect(markup).toContain('data-testid="send-completion-address"');
    // The echo renders the TYPED address — the only admissible source.
    expect(markup).toContain("typed@example.com宛にメールを送信しました。");
    expect(markup).toContain(
      "メール内のリンクからパスワードの再設定に進んでください。リンクは1時間有効です。",
    );
    expect(markup).toContain('data-testid="send-completion-resend"');
    expect(markup).toContain('data-testid="send-completion-guide"');
    expect(markup).toContain('data-testid="send-completion-change-address"');
    expect(markup).not.toContain('data-testid="reset-email"');
    expect(markup).not.toContain("reset-request-submit");
    // The resend re-POST carries the same address under the request intent.
    expect(markup).toContain('value="typed@example.com"');
    expect(markup).toContain('value="request"');
  });
});

describe("completion state cleanup and styled links", () => {
  const STATES: readonly [string, () => string][] = [
    ["request form", () => renderReset({})],
    ["password form", () => renderReset({ token: "tok" }, "/reset-password?token=tok")],
    [
      "refusal state",
      () => renderReset({ invalidToken: true }, "/reset-password?error=INVALID_TOKEN"),
    ],
    [
      "Sent successfully",
      () => renderReset({}, "/reset-password", { resetRequestSent: true, sentTo: "a@example.com" }),
    ],
  ];

  it.each(STATES)(
    "%s: every visible link uses wire-text styling and no <a> lacks a class",
    (_state, render) => {
      const anchors = render().match(/<a\s[^>]*>/g) ?? [];
      const bare = anchors.filter((tag) => !tag.includes("class="));
      expect(bare).toEqual([]);
    },
  );

  it.each(STATES)("%s: the design uses no amber tokens", (_state, render) => {
    expect(render()).not.toMatch(/amber/);
  });
});

describe("regression coverage for both normal states", () => {
  it("renders only the request form without a token and only the password form with one", () => {
    const request = renderReset({});
    expect(request).toContain('data-testid="reset-email"');
    expect(request).toContain('autoComplete="email"');
    expect(request).toContain('data-testid="reset-request-submit"');
    expect(request).not.toContain("reset-new-password");
    expect(request).not.toContain("reset-back-to-signin");

    const password = renderReset({ token: "tok" }, "/reset-password?token=tok");
    expect(password).toContain('data-testid="reset-new-password"');
    expect(password).toContain('data-testid="reset-submit"');
    expect(password).not.toContain('data-testid="reset-email"');
  });

  it("keeps the input and shows retry instructions and a sign-in link together on refusal", () => {
    const markup = renderReset({}, "/reset-password?returnTo=%2Fdecisions", {
      error: "Reset link request refused.",
      email: "kept@example.com",
    });
    expect(markup).toContain('data-testid="reset-error-recovery"');
    expect(markup).toContain("入力内容を残したままここで再試行できます");
    expect(markup).toContain('href="/signin?returnTo=%2Fdecisions"');
    expect(markup).toContain('data-testid="reset-email"');
    expect(markup).toContain('value="kept@example.com"');
  });
});
