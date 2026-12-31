import { test } from "@playwright/test";
import { expectEntrancesDrawn, LOCALES, pinLocale } from "../helpers/entrance-catalog";

/**
 * The entrances only the signup lane's server draws (self sign-up on, a mailer configured): each is
 * opened as a document in the four locales and read as an entrance (ADR-0099). Anonymous and
 * read-only. `/welcome` needs a fresh session and is read in signin-magic-link.spec.ts.
 * Pin the cookie so each language chain runs under the same English browser.
 */
for (const locale of LOCALES) {
  test(`${locale}: /reset-password, /org/signup and /org/signup/verify hydrate with the entrance tier and locale chain`, async ({
    page,
    context,
    baseURL,
  }) => {
    test.setTimeout(120_000);
    await pinLocale(context, baseURL as string, locale);
    await expectEntrancesDrawn(page, locale, [
      "/reset-password",
      "/org/signup",
      "/org/signup/verify",
    ]);
  });
}
