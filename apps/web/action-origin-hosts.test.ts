import { describe, expect, it } from "vitest";
import { actionOriginHosts } from "./action-origin-hosts";

describe("actionOriginHosts", () => {
  it("is empty when no public origin is pinned — the framework keeps strict same-origin", () => {
    expect(actionOriginHosts({})).toEqual([]);
    expect(actionOriginHosts({ BETTER_AUTH_URL: "", RAILWAY_PUBLIC_DOMAIN: "  " })).toEqual([]);
  });

  it("takes the host of BETTER_AUTH_URL and MW_PUBLIC_WEB_URL, port included", () => {
    expect(
      actionOriginHosts({
        BETTER_AUTH_URL: "https://app.example.test",
        MW_PUBLIC_WEB_URL: "https://web.example.test:8443/",
      }),
    ).toEqual(["app.example.test", "web.example.test:8443"]);
  });

  it("takes RAILWAY_PUBLIC_DOMAIN as a bare host", () => {
    expect(actionOriginHosts({ RAILWAY_PUBLIC_DOMAIN: "web-pr-1234.platform.example" })).toEqual([
      "web-pr-1234.platform.example",
    ]);
  });

  it("deduplicates the same host stated by several pins and lowercases it", () => {
    expect(
      actionOriginHosts({
        BETTER_AUTH_URL: "https://Market-Dev.platform.example",
        MW_PUBLIC_WEB_URL: "https://market-dev.platform.example",
        RAILWAY_PUBLIC_DOMAIN: "market-dev.platform.example",
      }),
    ).toEqual(["market-dev.platform.example"]);
  });

  it("never mints an entry from a malformed or non-http pin", () => {
    expect(
      actionOriginHosts({
        BETTER_AUTH_URL: "app.example.test",
        MW_PUBLIC_WEB_URL: "ftp://files.example.test",
        RAILWAY_PUBLIC_DOMAIN: "evil.example/path",
      }),
    ).toEqual([]);
    expect(actionOriginHosts({ RAILWAY_PUBLIC_DOMAIN: "*.platform.example" })).toEqual([]);
    expect(actionOriginHosts({ RAILWAY_PUBLIC_DOMAIN: "host.example:70000" })).toEqual([]);
  });
});
