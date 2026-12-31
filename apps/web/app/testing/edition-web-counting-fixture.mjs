// A fake EE web module that counts how many times it is evaluated: the build
// takes its routes, its catalogs, its fragments, its navigation items and its
// style sources from one read of the module (vite.config.test.ts). The count lives on globalThis so that it survives the
// module being evaluated afresh — a second evaluation is exactly what the
// test has to tell apart. Plain .mjs for the same reason as
// edition-web-routes-fixture.mjs.
import { fileURLToPath } from "node:url";
import { orgSettingsNavSeat, styleguideSectionsPoint } from "@matchwire/edition";
import {
  oneWebCatalog,
  oneWebFragment,
  oneWebNavItem,
  oneWebRoute,
} from "@matchwire/edition/testing";

export const EVALUATIONS = Symbol.for("matchwire.testing.edition-web-counting-fixture.evaluations");

globalThis[EVALUATIONS] = (globalThis[EVALUATIONS] ?? 0) + 1;

const evaluation = globalThis[EVALUATIONS];

export const routes = [
  {
    ...oneWebRoute(fileURLToPath(new URL("./edition-web-route-fixture.tsx", import.meta.url))),
    path: `test-ee-evaluation-${evaluation}`,
  },
  // The page the navigation item leads to: its path, too, names the evaluation.
  {
    ...oneWebRoute(fileURLToPath(new URL("./edition-web-route-fixture.tsx", import.meta.url))),
    id: "test-ee-nav",
    path: `org/test-ee-evaluation-${evaluation}`,
    shell: "staff",
  },
];

export const catalogs = [
  {
    ...oneWebCatalog(["en", "ja", "zh-Hans", "zh-Hant"]),
    namespace: `testEeEvaluation${evaluation}`,
  },
];

// The first evaluation's fragment names the fake component; a later one would
// name the route module instead, which is a file but not the one the test
// expects to find in the table.
const fragmentFile =
  evaluation === 1 ? "./edition-web-fragment-fixture.tsx" : "./edition-web-route-fixture.tsx";

export const fragments = [
  oneWebFragment(styleguideSectionsPoint, {
    component: fileURLToPath(new URL(fragmentFile, import.meta.url)),
  }),
];

export const navItems = [
  oneWebNavItem(orgSettingsNavSeat, {
    route: "test-ee-nav",
    label: `testEeEvaluation${evaluation}:word`,
    testId: "org-nav-test-ee",
  }),
];

// The first evaluation adds no directory; a later one would name a directory
// that does not exist, which the read refuses — so a configuration that came
// back took its style sources from the first evaluation too.
export const tabs = [];

export const styleSources = evaluation === 1 ? [] : ["/edition-web-counting-fixture/evaluation-2"];
