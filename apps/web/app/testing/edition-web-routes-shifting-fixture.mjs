// A fake EE web module whose one route answers a different path every time
// its entry is read: the build must state its fact and build its table from
// one and the same read (vite.config.test.ts). The count lives on globalThis
// so that it survives the module being evaluated afresh — a second evaluation
// is exactly what the test has to tell apart. Plain .mjs for the same reason
// as edition-web-routes-fixture.mjs.
import { fileURLToPath } from "node:url";

export const READS = Symbol.for("matchwire.testing.edition-web-routes-shifting-fixture.reads");

export const routes = [
  {
    id: "test-ee-route",
    get path() {
      globalThis[READS] = (globalThis[READS] ?? 0) + 1;
      return `test-ee-read-${globalThis[READS]}`;
    },
    file: fileURLToPath(new URL("./edition-web-route-fixture.tsx", import.meta.url)),
  },
];

export const catalogs = [];

export const fragments = [];

export const navItems = [];

export const tabs = [];

export const styleSources = [];
