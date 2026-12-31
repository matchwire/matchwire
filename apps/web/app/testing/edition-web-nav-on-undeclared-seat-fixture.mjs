// A fake EE web module whose one navigation item goes to the seat for tests,
// which no page of the app declares: the build refuses it
// (vite.config.test.ts). Plain .mjs for the same reason as
// edition-web-routes-fixture.mjs.
import { fileURLToPath } from "node:url";
import {
  oneWebCatalog,
  oneWebNavItem,
  oneWebRoute,
  testEeNavSeat,
} from "@matchwire/edition/testing";

export const routes = [
  {
    ...oneWebRoute(fileURLToPath(new URL("./edition-web-route-fixture.tsx", import.meta.url))),
    id: "test-ee-nav",
    path: "org/test-ee-nav",
    shell: "staff",
  },
];

export const catalogs = [oneWebCatalog(["en", "ja", "zh-Hans", "zh-Hant"])];

export const fragments = [];

export const navItems = [
  oneWebNavItem(testEeNavSeat, {
    route: "test-ee-nav",
    label: "testEeCatalog:word",
    testId: "org-nav-test-ee",
  }),
];

export const tabs = [];

export const styleSources = [];
