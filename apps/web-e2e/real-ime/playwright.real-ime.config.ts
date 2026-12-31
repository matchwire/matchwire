import { defineConfig } from "@playwright/test";
import pinned from "../playwright.config.ts";

// The real Japanese input walk (README.md beside this file): one worker, the
// production bundle on the pinned lane's own server entry. The walk launches
// its own headed Chrome for Testing. Run by hand on a Mac; no CI job names
// this file.
const servers = Array.isArray(pinned.webServer) ? pinned.webServer : [];
const pinnedServer = servers[0];
if (pinnedServer === undefined) throw new Error("the pinned lane has no web server entry");

export default defineConfig({
  testDir: ".",
  testMatch: /real-ime\.walk\.ts$/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "list",
  globalSetup: "../voiceover/global-setup.ts",
  webServer: [pinnedServer],
});
