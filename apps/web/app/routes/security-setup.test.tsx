import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import type { Route } from "./+types/security-setup";
import SecuritySetup from "./security-setup";

/**
 * The sheet as the server draws it — one render, no effect, which is all a
 * browser without JavaScript ever gets, and what a browser with JavaScript
 * shows until the page is wired. The stage on screen has to come from the
 * answer the form's own POST returned. The faces a wired page moves between
 * are pinned by `security-setup.interaction.test.tsx`.
 */

type LoaderData = Route.ComponentProps["loaderData"];

const LOADER_DATA: LoaderData = {
  metaTitle: "Account setup — matchwire",
  email: "kanade.mikumo@example.com",
  next: CANDIDATE_HOME_HREF,
  hasCredential: true,
  twoFactorStartAsksPassword: true,
  allowedCountries: [{ alpha2: "JP", callingCode: "81" }],
  enrollment: null,
};

function render(
  actionData: Route.ComponentProps["actionData"],
  hasCredential = true,
  twoFactorStartAsksPassword = true,
): string {
  const loaderData: LoaderData = { ...LOADER_DATA, hasCredential, twoFactorStartAsksPassword };
  const Stub = createRoutesStub([
    {
      path: "/security-setup",
      Component: () => (
        <SecuritySetup {...({ loaderData, actionData } as unknown as Route.ComponentProps)} />
      ),
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/security-setup"]} />
    </I18nextProvider>,
  );
}

const START_FACE = [
  'data-testid="security-setup-2fa-start"',
  'data-testid="security-setup-2fa-password"',
  'data-testid="security-setup-2fa-passwordless-note"',
];

describe("server rendering follows the step in the action response", () => {
  it.each([
    ["user with a password", true],
    ["user without a password", false],
  ])(
    "successful start shows phone input in place of the start screen — %s",
    (_who, hasCredential) => {
      const markup = render({ twoFactorStage: "input" }, hasCredential);
      expect(markup).toContain('data-testid="security-setup-2fa-input-stage"');
      expect(markup).toContain('data-testid="security-setup-2fa-number-input"');
      expect(markup).toContain('name="intent" value="start-2fa-phone"');
      for (const part of START_FACE) expect(markup).not.toContain(part);
      // The skip stays beside every stage but the completion face (D-019).
      expect(markup).toContain('data-testid="security-setup-skip"');
    },
  );

  it("a rejected phone number shows the input with an error banner and stays on the phone step", () => {
    const markup = render({
      error: "The phone number format is invalid.",
      twoFactorStage: "input",
    });
    expect(markup).toContain('data-testid="security-setup-error"');
    expect(markup).toContain("The phone number format is invalid.");
    expect(markup).toContain('data-testid="security-setup-2fa-input-stage"');
    for (const part of START_FACE) expect(markup).not.toContain(part);
  });

  it.each([
    ["user with a password", true, 'data-testid="security-setup-2fa-password"'],
    ["user without a password", false, 'data-testid="security-setup-2fa-passwordless-note"'],
  ])(
    "submission before successful start shows the error banner and start screen without the phone step — %s",
    (_who, hasCredential, field) => {
      // The action's inferred answer type folds this arm into `{ error }`.
      const answer = { error: "There is a problem with your submission.", twoFactorStage: "start" };
      const markup = render(answer as Route.ComponentProps["actionData"], hasCredential);
      expect(markup).toContain('data-testid="security-setup-error"');
      expect(markup).toContain("There is a problem with your submission.");
      expect(markup).toContain('data-testid="security-setup-2fa-start"');
      expect(markup).toContain(field);
      expect(markup).not.toContain('data-testid="security-setup-2fa-input-stage"');
      expect(markup).not.toContain('data-testid="security-setup-2fa-code-stage"');
    },
  );
});

/**
 * The start's password field as the server draws it (docs/decisions/0273,
 * D-026): absent for a person verified a moment ago who has not registered
 * yet, and drawn again — the sentence under it, not in the band — by an
 * answer that asks for the password, which is all a browser without
 * JavaScript gets after a send from the face without the field.
 */
describe("server rendering of the start password field", () => {
  it("recent authentication shows only the enrollment button without the field, hints or notes", () => {
    const markup = render(undefined, true, false);
    expect(markup).toContain('data-testid="security-setup-2fa-start"');
    expect(markup).not.toContain('data-testid="security-setup-2fa-password"');
    expect(markup).not.toContain('data-testid="security-setup-2fa-passwordless-note"');
    expect(markup).not.toContain("現在のパスワードを入力して");
  });

  it("uses noValidate and omits required to display validation below the field instead of a browser popup", () => {
    const markup = render(undefined);
    const form = markup.slice(
      markup.lastIndexOf("<form", markup.indexOf("security-setup-2fa-password")),
    );
    expect(form.slice(0, form.indexOf(">"))).toMatch(/novalidate/i);
    const input = markup.slice(
      markup.lastIndexOf("<input", markup.indexOf('data-testid="security-setup-2fa-password"')),
    );
    expect(input.slice(0, input.indexOf(">"))).not.toMatch(/\srequired/);
  });

  it.each([
    [
      "submission from a screen without the field",
      false,
      "Please enter your current password because too much time has passed.",
    ],
    ["empty submission from a screen with the field", true, "Please enter your password."],
  ])(
    "field-specific responses reveal the field with an inline message and no banner — %s",
    (_who, asks, sentence) => {
      const answer = { error: sentence, field: "password" };
      const markup = render(answer as Route.ComponentProps["actionData"], true, asks);
      expect(markup).toContain('data-testid="security-setup-2fa-password"');
      expect(markup).toContain('data-testid="security-setup-2fa-password-error"');
      expect(markup).toContain(sentence);
      expect(markup).not.toContain('data-testid="security-setup-error"');
      expect(markup).not.toContain('data-testid="security-setup-2fa-input-stage"');
    },
  );
});

describe("server rendering supports code and phone submission without JavaScript", () => {
  const ENROLLMENT = {
    stage: "code" as const,
    sentTo: "+819012345678",
    expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
  };
  const tagsOf = (markup: string): string[] => markup.match(/<[a-z][^>]*>/g) ?? [];
  const tagByTestId = (markup: string, testId: string): string =>
    tagsOf(markup).find((tag) => tag.includes(`data-testid="${testId}"`)) ?? "";
  /** The `<form …>…</form>` that holds the tag carrying `testId`. */
  const formAround = (markup: string, testId: string): string => {
    const at = markup.indexOf(`data-testid="${testId}"`);
    expect(at).toBeGreaterThan(-1);
    return markup.slice(markup.lastIndexOf("<form", at), markup.indexOf("</form>", at));
  };
  const renderCodeStage = (): string => {
    const loaderData: LoaderData = { ...LOADER_DATA, enrollment: ENROLLMENT };
    const Stub = createRoutesStub([
      {
        path: "/security-setup",
        Component: () => (
          <SecuritySetup
            {...({ loaderData, actionData: undefined } as unknown as Route.ComponentProps)}
          />
        ),
      },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/security-setup"]} />
      </I18nextProvider>,
    );
  };

  it("resend and activate submit separate POST forms with their own intents", () => {
    const markup = renderCodeStage();
    const resend = formAround(markup, "security-setup-2fa-resend");
    const activate = formAround(markup, "security-setup-2fa-activate");
    expect(resend).not.toBe(activate);
    for (const form of [resend, activate]) {
      expect(tagsOf(form)[0]).toContain('method="post"');
    }
    expect(resend).toContain('<input type="hidden" name="intent" value="resend-2fa-code"/>');
    expect(activate).toContain('<input type="hidden" name="intent" value="activate-2fa"/>');
    expect(tagByTestId(markup, "security-setup-2fa-resend")).toContain('type="submit"');
    expect(tagByTestId(markup, "security-setup-2fa-activate")).toContain('type="submit"');
  });

  it("all six inputs have name=code inside the activation form and the activate button omits disabled", () => {
    const markup = renderCodeStage();
    const activate = formAround(markup, "security-setup-2fa-activate");
    const codeFields = tagsOf(activate).filter((tag) => tag.includes('name="code"'));
    expect(codeFields).toHaveLength(6);
    for (const field of codeFields) expect(field).toContain('type="text"');
    expect(tagByTestId(markup, "security-setup-2fa-activate")).not.toMatch(/\sdisabled=""/);
    expect(formAround(markup, "security-setup-2fa-resend")).not.toContain('name="code"');
  });

  it("the contact checkbox in the phone form defaults to checked and has no hidden value", () => {
    const markup = render({ twoFactorStage: "input" });
    const form = formAround(markup, "security-setup-2fa-contact-use");
    const toggle = tagByTestId(markup, "security-setup-2fa-contact-use");
    expect(form).toContain('value="start-2fa-phone"');
    expect(toggle).toMatch(/^<input /);
    expect(toggle).toContain('type="checkbox"');
    expect(toggle).toContain('role="switch"');
    expect(toggle).toContain('name="contactUse"');
    expect(toggle).toContain('checked=""');
    expect(markup).not.toMatch(/<input[^>]*type="hidden"[^>]*name="contactUse"/);
  });
});
