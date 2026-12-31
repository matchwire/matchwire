import { defineConfig } from "@playwright/test";
import { axeProjects } from "./helpers/axe-baseline.ts";
import { VRT_PROJECTS } from "./helpers/vrt-inventory.ts";
import { vrtProjectUse } from "./helpers/vrt-projects.ts";
import { vrtConfig } from "./playwright.vrt.config.ts";

// With no endpoint the short Ready notice fits inside 320×480. Show the
// full connection steps on the community server so the bar checks scroll
// both Ready pages at the 30rem boundary. No test connects a client.
const webServer = vrtConfig.webServer.map((server) =>
  new URL(server.url).origin === vrtConfig.use.baseURL
    ? { ...server, env: { ...server.env, MW_PUBLIC_BACKEND_URL: "https://api.example.test" } }
    : server,
);

// The accessibility smoke is deliberately a thin view over the VRT harness:
// same web servers, database seed, captured sessions, locale, clock, URL
// inventory and the four projects whose viewport the ledger knows (light/dark
// × desktop/mobile — the visual lane's tablet projects are not scanned),
// rendered in the same browsers (helpers/vrt-projects.ts). Persona is
// selected by the shared target's storageState inside the spec.
export default defineConfig(
  { ...vrtConfig, webServer },
  {
    testDir: "./tests/axe",
    testMatch: /\.axe\.spec\.ts$/,
    reporter: process.env.CI ? "line" : "list",
    projects: axeProjects(VRT_PROJECTS).map((project) => ({
      name: project.name,
      // Override the VRT project's @desktop/@mobile title filter: axe tests
      // carry the shared target id instead of a screenshot viewport tag.
      grep: /./,
      use: vrtProjectUse(project),
    })),
  },
);
