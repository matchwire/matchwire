// A fake EE web module whose one fragment goes to a point no page declares —
// the point for tests, which is not among the app's own: what the build must
// refuse before it puts anything into the app (vite.config.test.ts). Plain
// .mjs for the same reason as edition-web-routes-fixture.mjs.
import { fileURLToPath } from "node:url";
import { oneWebFragment, testEeFragmentPoint } from "@matchwire/edition/testing";

export const routes = [];

export const catalogs = [];

export const fragments = [
  oneWebFragment(testEeFragmentPoint, {
    component: fileURLToPath(new URL("./edition-web-fragment-fixture.tsx", import.meta.url)),
  }),
];

export const navItems = [];

export const tabs = [];

export const styleSources = [];
