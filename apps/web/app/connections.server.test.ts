import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { connectionGuide } from "./connections.server";
import { SUPPORTED_LOCALES } from "./i18n/config";

const request = new Request("https://market.test/ready?invite=private");
beforeEach(() => {
  vi.stubEnv("MW_PUBLIC_WEB_URL", undefined);
  vi.stubEnv("MW_PUBLIC_AI_HELP_URL", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("locale-aware documentation manual URLs", () => {
  test.each([
    ["en", ""],
    ["ja", "/ja"],
    ["zh-Hans", "/zh-Hans"],
    ["zh-Hant", "/zh-Hant"],
  ] as const)("%s resolves candidate product and shared staff URLs", (locale, prefix) => {
    vi.stubEnv("MW_PUBLIC_BACKEND_URL", "https://api.test/");
    for (const directory of [
      "https://docs.test",
      "https://docs.test/community/v1",
      "https://docs.test/enterprise/v2/",
    ]) {
      vi.stubEnv("MW_PUBLIC_DOCS_URL", directory);
      vi.stubEnv("MW_PUBLIC_AI_HELP_URL", " ");
      const root = `${directory.replace(/\/$/, "")}${prefix}/docs/connect`;
      expect(connectionGuide(request, locale, "candidate")).toEqual({
        mcpUrl: "https://api.test/mcp",
        docsUrls: { claude: `${root}/claude`, codex: `${root}/codex` },
      });
      const org = `${root}/org`;
      expect(connectionGuide(request, locale, "employer")).toEqual({
        mcpUrl: "https://api.test/mcp/org",
        docsUrls: { claude: org, codex: org },
      });
    }
  });

  test.each([
    undefined,
    "",
    "   ",
    ":not-a-url",
    "https://docs.test/?",
    "https://docs.test/#anchor",
    "https://user@docs.test",
    "ftp://docs.test",
    "https://matchwire.ai",
  ])("missing or invalid manual directory (%s)", (directory) => {
    vi.stubEnv("MW_PUBLIC_DOCS_URL", directory);
    for (const locale of SUPPORTED_LOCALES) {
      for (const role of ["candidate", "employer"] as const) {
        expect(connectionGuide(request, locale, role).docsUrls).toEqual({
          claude: null,
          codex: null,
        });
      }
    }
  });

  test("an explicit guide supersedes the manual even if invalid", () => {
    vi.stubEnv("MW_PUBLIC_DOCS_URL", "https://docs.test");
    const url = "https://market.test/help/ai?client=all#revoke";
    vi.stubEnv("MW_PUBLIC_AI_HELP_URL", url);
    expect(connectionGuide(request, "ja", "employer").docsUrls).toEqual({
      claude: url,
      codex: url,
    });
    for (const invalid of ["https://matchwire.ai/help/ai", ":not-a-url"]) {
      vi.stubEnv("MW_PUBLIC_AI_HELP_URL", invalid);
      expect(connectionGuide(request, "ja", "candidate").docsUrls).toEqual({
        claude: null,
        codex: null,
      });
    }
    vi.stubEnv("MW_PUBLIC_WEB_URL", "https://app.matchwire.ai");
    const official = "https://matchwire.ai/ja/help/ai#candidate";
    expect(connectionGuide(request, "ja", "candidate").docsUrls).toEqual({
      claude: official,
      codex: official,
    });
  });
});

test.each([
  undefined,
  " ",
  "file:///tmp",
  "http://backend.test",
  "https://user@api.test",
  "https://api.test/path",
  "https://api.test?query",
  "https://api.test/#fragment",
])("never suggest an unusable backend or OAuth's fallback (%s)", (value) => {
  vi.stubEnv("MW_PUBLIC_BACKEND_URL", value);
  for (const role of ["candidate", "employer"] as const)
    expect(connectionGuide(request, "ja", role).mcpUrl).toBeNull();
});
test.each(["http://127.0.0.2:8888", "http://localhost:8080", "http://[::1]"])(
  "allows a loopback backend (%s)",
  (origin) => {
    vi.stubEnv("MW_PUBLIC_BACKEND_URL", origin);
    expect(connectionGuide(request, "en", "employer").mcpUrl).toBe(`${origin}/mcp/org`);
  },
);
