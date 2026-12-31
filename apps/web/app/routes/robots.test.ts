import { afterEach, describe, expect, it, vi } from "vitest";
import { checkRobots } from "../../../../scripts/verify-crawler-policy";
import { indexingPolicy } from "../indexing.server";
import { previewGate } from "../preview-gate.server";
import { action, loader } from "./robots";
import type { Route } from "./+types/robots";

vi.mock("@matchwire/db", () => ({
  getDb: () => {
    throw new Error("robots must not read DB");
  },
}));
afterEach(() => vi.unstubAllEnvs());
const callLoader = (request: Request) => loader({ request } as Route.LoaderArgs);
describe("anonymous robots discovery", () => {
  it.each(["GET", "HEAD"])("%s keeps configured production origin on previews", async (method) => {
    vi.stubEnv("MW_PUBLIC_WEB_URL", "https://app.matchwire.ai");
    const response = callLoader(
      new Request("https://preview.test/robots.txt?origin=https://wrong.test", {
        method,
        headers: { Forwarded: "host=wrong.test", "X-Forwarded-Host": "wrong.test" },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await response.text()).toBe(
      method === "HEAD" ? "" : "Sitemap: https://app.matchwire.ai/sitemap-jobs.xml\n",
    );
  });
  it.each([undefined, "", "   "])(
    "retains self-host request-origin fallback (%s)",
    async (value) => {
      vi.stubEnv("MW_PUBLIC_WEB_URL", value);
      const body = await callLoader(new Request("https://local.test/robots.txt")).text();
      checkRobots(body, "https://local.test", "https://local.test/sitemap-jobs.xml", [
        "/public/jobs",
        "/assets/script.js",
        "/settings",
      ]);
    },
  );
  it("refuses mutation without reading or writing state", async () => {
    expect(action().status).toBe(405);
    expect(action().headers.get("allow")).toBe("GET, HEAD");
    expect(await action().text()).toBe("");
  });
  it.each([false, true])(
    "outer private and Basic preview gates remain effective (authenticated=%s)",
    async (authenticated) => {
      vi.stubEnv("MW_BASIC_AUTH", "test:credential");
      const request = new Request("https://preview.test/robots.txt", {
        headers: authenticated
          ? { Authorization: `Basic ${Buffer.from("test:credential").toString("base64")}` }
          : {},
      });
      const response = await indexingPolicy(
        { request },
        async () => (await previewGate({ request }, async () => callLoader(request)))!,
      );
      expect(response.status).toBe(authenticated ? 200 : 401);
      expect(response.headers.get("x-robots-tag")).toContain("noindex");
      expect(response.headers.get("cache-control")).toContain("no-store");
      if (authenticated) expect(await response.text()).toContain("Sitemap:");
    },
  );
});
