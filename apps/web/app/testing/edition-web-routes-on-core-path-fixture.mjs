// A fake EE web module whose one route sits on a core path and declares itself
// outside the form content-type rule: what the build must refuse before it
// states anything about the module (vite.config.test.ts). Plain .mjs for the
// same reason as edition-web-routes-fixture.mjs.
import { fileURLToPath } from "node:url";
import { oneWebRoute } from "@matchwire/edition/testing";

export const routes = [
  {
    ...oneWebRoute(fileURLToPath(new URL("./edition-web-route-fixture.tsx", import.meta.url))),
    path: "signin",
    formContentTypeGate: "exempt",
  },
];

export const catalogs = [];

export const fragments = [];

export const navItems = [];

export const tabs = [];

export const styleSources = [];
