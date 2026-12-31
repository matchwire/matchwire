// Acceptance tests for the dev auth base-URL pin: the pin appears exactly when
// a social provider is fully configured, and an explicit BETTER_AUTH_URL always
// wins. That `just dev` threads the script's output into the dev run is
// dev.test.mjs's "root pnpm dev and just dev keep the launcher, task, port, and
// auth wiring".
import assert from "node:assert/strict";
import { test } from "node:test";
import { configuredProviders, devAuthBaseUrl } from "./dev-auth-base-url.mjs";

test("a complete provider pair pins the base URL to this checkout's web origin", () => {
  const env = { MW_OAUTH_GOOGLE_CLIENT_ID: "id", MW_OAUTH_GOOGLE_CLIENT_SECRET: "secret" };
  assert.equal(devAuthBaseUrl(env, "16018"), "http://localhost:16018");
});

test("no OAuth pair leaves the base URL unpinned", () => {
  assert.equal(devAuthBaseUrl({}, "5173"), "");
  assert.equal(devAuthBaseUrl({ MW_SMTP_URL: "smtp://localhost:1025" }, "5173"), "");
});

test("a half-set pair leaves the base URL unpinned, like the app's own env gate", () => {
  assert.equal(devAuthBaseUrl({ MW_OAUTH_GOOGLE_CLIENT_ID: "id" }, "5173"), "");
  assert.equal(devAuthBaseUrl({ MW_OAUTH_GOOGLE_CLIENT_SECRET: "secret" }, "5173"), "");
  assert.equal(
    devAuthBaseUrl({ MW_OAUTH_GOOGLE_CLIENT_ID: "id", MW_OAUTH_GOOGLE_CLIENT_SECRET: "" }, "5173"),
    "",
  );
});

test("an explicit BETTER_AUTH_URL wins — echoed back so the recipe's export cannot shadow it", () => {
  const env = {
    BETTER_AUTH_URL: "https://mw.ngrok.dev",
    MW_OAUTH_GOOGLE_CLIENT_ID: "id",
    MW_OAUTH_GOOGLE_CLIENT_SECRET: "secret",
  };
  assert.equal(devAuthBaseUrl(env, "16018"), "https://mw.ngrok.dev");
});

test("a pin without OAuth is also echoed back — mailed absolute URLs rely on it", () => {
  const env = { BETTER_AUTH_URL: "http://localhost:16018" };
  assert.equal(devAuthBaseUrl(env, "16018"), "http://localhost:16018");
});

test("configuredProviders reports every complete pair, sorted", () => {
  const env = {
    MW_OAUTH_GOOGLE_CLIENT_ID: "id",
    MW_OAUTH_GOOGLE_CLIENT_SECRET: "secret",
    MW_OAUTH_FACEBOOK_CLIENT_ID: "id",
    MW_OAUTH_FACEBOOK_CLIENT_SECRET: "secret",
    MW_OAUTH_LINKEDIN_CLIENT_ID: "id",
  };
  assert.deepEqual(configuredProviders(env), ["FACEBOOK", "GOOGLE"]);
});
