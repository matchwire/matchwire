import { afterEach, expect, test, vi } from "vitest";
import { operatorHelp } from "./operator-help.server";

afterEach(() => {
  vi.unstubAllEnvs();
});

test.each([
  ["en", ""],
  ["ja", "/ja"],
  ["zh-Hans", "/zh-hans"],
  ["zh-Hant", "/zh-hant"],
] as const)(
  "%s on the official service chooses the article section for each role",
  (locale, prefix) => {
    vi.stubEnv("MW_PUBLIC_HELP_URL", "https://other.test");
    vi.stubEnv("MW_PUBLIC_SUPPORT_URL", "https://other.test");
    vi.stubEnv("MW_PUBLIC_AI_HELP_URL", "https://other.test");
    const { links, guides } = operatorHelp("https://app.matchwire.ai", locale);
    const base = `https://matchwire.ai${prefix}/help`;
    expect(links()).toEqual({ help: base, support: `${base}/recovery` });
    for (const role of ["candidate", "employer"] as const) {
      expect(links(role)).toEqual({
        help: `${base}?role=${role}`,
        support: `${base}/recovery#${role}`,
      });
      const url = `${base}/ai#${role}`;
      expect(guides(role)).toEqual({ claude: url, codex: url });
    }
  },
);

test.each(["https://preview.matchwire.ai", "http://app.matchwire.ai", "https://commercial.test"])(
  "%s uses the operator's own links independently",
  (origin) => {
    vi.stubEnv("MW_MARKETING_SITE_URL", "https://matchwire.ai");
    vi.stubEnv("MW_EE_MODULE", "@example/commercial");
    const help = "https://help.example.test/path?view=all#help";
    const support = "http://desk.example.test/ticket";
    vi.stubEnv("MW_PUBLIC_HELP_URL", help);
    vi.stubEnv("MW_PUBLIC_SUPPORT_URL", support);
    expect(operatorHelp(origin, "ja").links()).toEqual({ help, support });
    vi.stubEnv("MW_PUBLIC_SUPPORT_URL", "https://app.matchwire.ai");
    expect(operatorHelp(origin, "ja").links("candidate")).toEqual({ help, support: null });
    vi.stubEnv("MW_PUBLIC_HELP_URL", undefined);
    vi.stubEnv("MW_PUBLIC_SUPPORT_URL", support);
    expect(operatorHelp(origin, "ja").links("employer")).toEqual({ help: null, support });
  },
);

test.each([
  undefined,
  " ",
  "/relative",
  "https:bad",
  "ftp://desk.test",
  "mailto:help@desk.test",
  "https://user:pass@desk.test",
  "https://matchwire.ai/help",
  "https://www.matchwire.ai./help",
])("a separate market omits unavailable or inappropriate destinations (%s)", (value) => {
  vi.stubEnv("MW_PUBLIC_HELP_URL", value);
  vi.stubEnv("MW_PUBLIC_SUPPORT_URL", value);
  expect(operatorHelp("https://other.test", "en").links()).toEqual({ help: null, support: null });
});
