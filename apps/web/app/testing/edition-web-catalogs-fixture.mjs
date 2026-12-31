// A fake EE web module that adds copy and no route: one namespace that
// travels with the rest of the catalog (the single-item fake) and one
// declared for the sign-up entrance, each in the four languages. The tests of
// the build's configuration name it in MW_EE_WEB_MODULE. Plain .mjs for the
// same reason as edition-web-routes-fixture.mjs.
import { oneWebCatalog } from "@matchwire/edition/testing";

// The languages are spelt out: the module is loaded by the build's
// configuration, outside the app's own module graph.
const LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"];

export const routes = [];

export const catalogs = [
  oneWebCatalog(LOCALES),
  {
    namespace: "testEeEntrance",
    tier: "entrance",
    locales: Object.fromEntries(
      LOCALES.map((locale) => [locale, { word: `test-ee entrance word (${locale})` }]),
    ),
  },
];

export const fragments = [];

export const navItems = [];

export const tabs = [];

export const styleSources = [];
