import { generateKeyPairSync } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";
import { E2E_PORT } from "../helpers/db.ts";
import pinned from "../playwright.config.ts";

// The VoiceOver walks (README.md beside this file): one headed browser, one
// worker, the production bundle on the pinned lane's own server entry. Run
// by hand on a Mac; no CI job names this file.
const servers = Array.isArray(pinned.webServer) ? pinned.webServer : [];
const pinnedServer = servers[0];
if (pinnedServer === undefined) throw new Error("the pinned lane has no web server entry");

/** One walk per run, picked by `VO_WALK`: neither walk's command starts the other's scenes. */
const WALKS = {
  "close-beat": /close-beat\.walk\.ts$/,
  entrance: /entrance-landing\.walk\.ts$/,
} as const;
const walk = process.env.VO_WALK ?? "close-beat";
if (!Object.hasOwn(WALKS, walk))
  throw new Error(`VO_WALK must be one of ${Object.keys(WALKS).join(", ")}`);

/**
 * Where the entrance walk takes mail. Its server is the pinned lane's with a
 * configured mailer — the deployed posture, the only one that draws the sent
 * face and the reset page — and the walk itself listens here, keeping no
 * message (`entrance-landing.walk.ts`).
 */
export const ENTRANCE_SMTP_PORT = E2E_PORT + 12_000;

/**
 * A VAPID key pair made for this run alone. The entrance walk's push scenes
 * subscribe a real browser, and the server draws the push section only when
 * all three VAPID values are set; the pinned lane pins them empty. Nothing is
 * ever delivered with this pair, and it ends with the run.
 */
function walkVapid(): Record<string, string> {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const { x, y } = publicKey.export({ format: "jwk" });
  const { d } = privateKey.export({ format: "jwk" });
  if (x === undefined || y === undefined || d === undefined) throw new Error("no P-256 key pair");
  // The public key goes out as the uncompressed point: 0x04, then x and y.
  const point = Buffer.concat([
    Buffer.from([4]),
    Buffer.from(x, "base64url"),
    Buffer.from(y, "base64url"),
  ]);
  return {
    MW_VAPID_PUBLIC_KEY: point.toString("base64url"),
    MW_VAPID_PRIVATE_KEY: d,
    MW_VAPID_SUBJECT: "mailto:walk@example.test",
  };
}

const server =
  walk === "entrance"
    ? {
        ...pinnedServer,
        env: {
          ...pinnedServer.env,
          MW_SMTP_URL: `smtp://127.0.0.1:${ENTRANCE_SMTP_PORT}`,
          MW_SMTP_FROM: "matchwire walk <auth@example.test>",
          ...walkVapid(),
        },
      }
    : pinnedServer;

export default defineConfig({
  testDir: ".",
  testMatch: WALKS[walk as keyof typeof WALKS],
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: "list",
  timeout: 35 * 60_000,
  globalSetup: "./global-setup.ts",
  use: {
    ...devices["Desktop Chrome"],
    baseURL: `http://localhost:${E2E_PORT}`,
    locale: "ja-JP",
    // VO_HEADLESS draws no window, so it holds only for a dry run: a walk
    // with VoiceOver needs Chrome for Testing in front.
    headless: process.env.VO_DRY === "1" && process.env.VO_HEADLESS === "1",
    // VO_WATCH: the browser builds its accessibility tree with no screen
    // reader asking, so its notifications can be counted with VoiceOver off.
    launchOptions: process.env.VO_WATCH === "1" ? { args: ["--force-renderer-accessibility"] } : {},
  },
  webServer: [server],
});
