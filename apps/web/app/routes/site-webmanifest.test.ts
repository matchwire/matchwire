import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loader } from "./site-webmanifest";

// The retired apps/web/public/site.webmanifest, verbatim.
const STATIC_MANIFEST = {
  name: "matchwire",
  short_name: "matchwire",
  icons: [
    { src: "/icon-192.png", sizes: "192x192", type: "image/png" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png" },
    {
      src: "/icon-512-maskable.png",
      sizes: "512x512",
      type: "image/png",
      purpose: "maskable",
    },
  ],
  theme_color: "#fafafa",
  background_color: "#fafafa",
  display: "standalone",
  start_url: "/",
};

describe("site.webmanifest resource route", () => {
  beforeEach(() => {
    vi.stubEnv("MW_BRAND_BG", undefined);
    vi.stubEnv("MW_BRAND_BG_DARK", undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("is field-equal to the retired static manifest when unset", async () => {
    const response = loader();
    expect(response.headers.get("Content-Type")).toBe("application/manifest+json");
    expect(await response.json()).toEqual(STATIC_MANIFEST);
  });

  it("follows the resolved light background when MW_BRAND_BG is set", async () => {
    vi.stubEnv("MW_BRAND_BG", "#0e7490");
    const body = await loader().json();
    expect(body.theme_color).toBe("#0e7490");
    expect(body.background_color).toBe("#0e7490");
  });

  it("has no static file left to shadow the route", () => {
    expect(
      existsSync(fileURLToPath(new URL("../../public/site.webmanifest", import.meta.url))),
    ).toBe(false);
  });
});
