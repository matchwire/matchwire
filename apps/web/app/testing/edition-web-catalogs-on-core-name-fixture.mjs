// A fake EE web module whose one namespace takes a core namespace's name:
// what the build must refuse before it writes anything (vite.config.test.ts).
// Plain .mjs for the same reason as edition-web-routes-fixture.mjs.
import { oneWebCatalog } from "@matchwire/edition/testing";

export const routes = [];

export const catalogs = [
  { ...oneWebCatalog(["en", "ja", "zh-Hans", "zh-Hant"]), namespace: "common" },
];

export const fragments = [];

export const navItems = [];

export const tabs = [];

export const styleSources = [];
