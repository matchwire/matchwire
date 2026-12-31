// A fake EE web module that adds one fragment and nothing else: the fake
// component, at the end of the style guide's sections — the one point the app
// declares. The tests of the build's configuration name it in
// MW_EE_WEB_MODULE. Plain .mjs for the same reason as
// edition-web-routes-fixture.mjs.
import { fileURLToPath } from "node:url";
import { styleguideSectionsPoint } from "@matchwire/edition";
import { oneWebFragment } from "@matchwire/edition/testing";

export const routes = [];

export const catalogs = [];

export const fragments = [
  oneWebFragment(styleguideSectionsPoint, {
    component: fileURLToPath(new URL("./edition-web-fragment-fixture.tsx", import.meta.url)),
  }),
];

export const navItems = [];

export const tabs = [];

export const styleSources = [];
