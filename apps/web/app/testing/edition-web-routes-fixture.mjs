// The fake EE web module the route-table tests name in MW_EE_WEB_MODULE: one
// route, the single-item fake, pointing at the route module beside this file.
// Plain .mjs on purpose (the same carve-out as edition-register-fixture.mjs):
// the build's configuration imports the module with a real dynamic import(),
// and one named by a bare specifier is loaded by Node itself, so an entry
// point is JavaScript.
import { fileURLToPath } from "node:url";
import { oneWebRoute } from "@matchwire/edition/testing";

export const routes = [
  oneWebRoute(fileURLToPath(new URL("./edition-web-route-fixture.tsx", import.meta.url))),
];

// It adds routes only, and says so: a module without `catalogs`, `fragments`,
// `navItems` or `styleSources` is refused.
export const catalogs = [];

export const fragments = [];

export const navItems = [];

export const tabs = [];

export const styleSources = [];
