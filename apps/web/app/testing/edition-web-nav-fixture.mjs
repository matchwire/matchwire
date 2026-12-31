// A fake EE web module that adds one navigation item: a staff-shell page
// under org/, the one catalog namespace it says its label from, and one item
// at the organization settings' seat — the one seat the app declares — shown
// to administrators only. The tests of the build's configuration name it in
// MW_EE_WEB_MODULE. Plain .mjs for the same reason as
// edition-web-routes-fixture.mjs.
import { fileURLToPath } from "node:url";
import { orgSettingsNavSeat } from "@matchwire/edition";
import { oneWebCatalog, oneWebNavItem, oneWebRoute } from "@matchwire/edition/testing";

const here = (name) => fileURLToPath(new URL(name, import.meta.url));

export const routes = [
  {
    ...oneWebRoute(here("./edition-web-route-fixture.tsx")),
    id: "test-ee-nav",
    path: "org/test-ee-nav",
    shell: "staff",
  },
];

export const catalogs = [oneWebCatalog(["en", "ja", "zh-Hans", "zh-Hant"])];

export const fragments = [];

export const navItems = [
  oneWebNavItem(orgSettingsNavSeat, {
    route: "test-ee-nav",
    label: "testEeCatalog:word",
    testId: "org-nav-test-ee",
    visible: here("./edition-web-nav-visible-fixture.server.ts"),
  }),
];

export const tabs = [];

export const styleSources = [];
