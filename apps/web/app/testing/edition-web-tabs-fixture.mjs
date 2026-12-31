// A fake EE web module that adds one tab and nothing else: the fake panel at
// the staff settings modal's rail under the id `test-ee`, labelled from the one
// catalog namespace it brings. The tests of the build's configuration name it
// in MW_EE_WEB_MODULE. Plain .mjs for the same reason as
// edition-web-routes-fixture.mjs.
import { fileURLToPath } from "node:url";
import { staffSettingsTabSeat } from "@matchwire/edition";
import { oneWebCatalog, oneWebTab } from "@matchwire/edition/testing";

export const routes = [];

export const catalogs = [oneWebCatalog(["en", "ja", "zh-Hans", "zh-Hant"])];

export const fragments = [];

export const navItems = [];

export const tabs = [
  oneWebTab(staffSettingsTabSeat, {
    tab: "test-ee",
    label: "testEeCatalog:word",
    testId: "settings-tab-test-ee",
    component: fileURLToPath(new URL("./edition-web-tab-fixture.tsx", import.meta.url)),
  }),
];

export const styleSources = [];
