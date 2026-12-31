import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APP_ID,
  DOCS_WEBSITE_ID,
  OFFICIAL_APP_ORIGIN,
  OFFICIAL_DOCS_ORIGIN,
  OFFICIAL_ORGANIZATION,
  OFFICIAL_SAME_AS,
  ORGANIZATION_ID,
  officialEntityGraph,
  officialEntityScript,
  officialLegalName,
} from "./official-entity";

/**
 * The official entity's JSON-LD (docs/decisions/0244): the `@id` spellings are
 * a contract with the marketing site's structured data, so they are pinned
 * here as string literals — a drift in either repository shows up as a red
 * literal, never as a silently re-derived value. The legal name is the one
 * value the tree does not hold: it arrives as `MW_OFFICIAL_LEGAL_NAME`, so
 * the fixture below is a fictional operator.
 */

const LEGAL_NAME = "Hoge Inc.";

type Node = Record<string, unknown>;

const graphOf = (self: "app" | "docs") => officialEntityGraph(self)["@graph"] as Node[];
const nodeOf = (self: "app" | "docs", type: string) =>
  graphOf(self).find((node) => node["@type"] === type) as Node;

/**
 * The operator's real-world identifiers live on the site's legal pages and
 * in their owning issues, never in the product's JSON-LD. Keys are matched
 * by exact spelling on every node, recursively.
 */
const FORBIDDEN_KEYS = [
  "address",
  "telephone",
  "faxNumber",
  "streetAddress",
  "postalCode",
  "addressLocality",
  "addressRegion",
  "addressCountry",
  "taxID",
  "vatID",
  "iso6523Code",
  "leiCode",
  "duns",
  "naics",
  "foundingDate",
  "founder",
  "numberOfEmployees",
];

function keysDeep(value: unknown, into: string[] = []): string[] {
  if (Array.isArray(value)) for (const item of value) keysDeep(item, into);
  else if (value !== null && typeof value === "object") {
    for (const [key, child] of Object.entries(value as Node)) {
      into.push(key);
      keysDeep(child, into);
    }
  }
  return into;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("officialEntityGraph — the @id contract with the site (AC1, AC4)", () => {
  it("names the organization and the origin's own node under the site's exact @ids", () => {
    for (const self of ["app", "docs"] as const) {
      const graph = officialEntityGraph(self);
      expect(graph["@context"]).toBe("https://schema.org");
      expect(graph["@graph"]).toHaveLength(2);
      expect(nodeOf(self, "Organization")["@id"]).toBe("https://matchwire.ai/#organization");
    }
    expect(nodeOf("app", "WebApplication")["@id"]).toBe("https://app.matchwire.ai/#app");
    expect(nodeOf("docs", "WebSite")["@id"]).toBe("https://matchwire.dev/#website");
    expect(ORGANIZATION_ID).toBe("https://matchwire.ai/#organization");
    expect(APP_ID).toBe("https://app.matchwire.ai/#app");
    expect(DOCS_WEBSITE_ID).toBe("https://matchwire.dev/#website");
  });

  it("hangs the own node off the organization through provider / publisher, with the official urls", () => {
    const app = nodeOf("app", "WebApplication");
    expect(app.provider).toEqual({ "@id": ORGANIZATION_ID });
    expect(app.url).toBe("https://app.matchwire.ai");
    expect(app.url).toBe(OFFICIAL_APP_ORIGIN);
    expect(app.applicationCategory).toBe("BusinessApplication");
    const docs = nodeOf("docs", "WebSite");
    expect(docs.publisher).toEqual({ "@id": ORGANIZATION_ID });
    expect(docs.url).toBe("https://matchwire.dev");
    expect(docs.url).toBe(OFFICIAL_DOCS_ORIGIN);
    for (const self of ["app", "docs"] as const) {
      const ids = graphOf(self).map((node) => node["@id"]);
      expect(new Set(ids).size).toBe(ids.length);
    }
    // The own nodes' key sets are pinned like the organization's, so a
    // real-world identifier cannot ride in under a key the walk does not name.
    expect(Object.keys(app)).toEqual([
      "@type",
      "@id",
      "name",
      "url",
      "applicationCategory",
      "provider",
    ]);
    expect(Object.keys(docs)).toEqual(["@type", "@id", "name", "url", "publisher"]);
  });
});

describe("the Organization node is a transcription of the site (AC2, AC3)", () => {
  it("carries exactly the site's key set and values when the legal name is configured", () => {
    vi.stubEnv("MW_OFFICIAL_LEGAL_NAME", LEGAL_NAME);
    expect(officialLegalName()).toBe(LEGAL_NAME);
    for (const self of ["app", "docs"] as const) {
      const organization = nodeOf(self, "Organization");
      expect(Object.keys(organization)).toEqual([
        "@type",
        "@id",
        "name",
        "legalName",
        "url",
        "logo",
        "email",
        "sameAs",
      ]);
      expect(organization.name).toBe("matchwire");
      expect(organization.legalName).toBe(LEGAL_NAME);
      expect(organization.url).toBe("https://matchwire.ai");
      expect(organization.logo).toBe("https://matchwire.ai/icon-512.png");
      expect(organization.email).toBe("contact@matchwire.ai");
      expect(organization.name).not.toBe(organization.legalName);
    }
    expect(OFFICIAL_ORGANIZATION).toEqual({
      name: "matchwire",
      url: "https://matchwire.ai",
      logo: "https://matchwire.ai/icon-512.png",
      email: "contact@matchwire.ai",
    });
  });

  it.each(["", "   "])(
    "without the legal name (%j) the key `legalName` is absent and every other key keeps its place",
    (raw) => {
      vi.stubEnv("MW_OFFICIAL_LEGAL_NAME", raw);
      expect(officialLegalName()).toBeUndefined();
      for (const self of ["app", "docs"] as const) {
        const organization = nodeOf(self, "Organization");
        expect(Object.keys(organization)).toEqual([
          "@type",
          "@id",
          "name",
          "url",
          "logo",
          "email",
          "sameAs",
        ]);
        expect(organization.name).toBe("matchwire");
        expect(organization).not.toHaveProperty("legalName");
      }
    },
  );

  it("reads the variable at call time and trims it; an explicit third argument wins over the env", () => {
    vi.stubEnv("MW_OFFICIAL_LEGAL_NAME", `  ${LEGAL_NAME}  `);
    expect(nodeOf("app", "Organization").legalName).toBe(LEGAL_NAME);
    vi.stubEnv("MW_OFFICIAL_LEGAL_NAME", "");
    expect(nodeOf("app", "Organization")).not.toHaveProperty("legalName");
    const explicit = officialEntityGraph("app", OFFICIAL_SAME_AS, "Hoge Ltd.")["@graph"][0] as Node;
    expect(explicit.legalName).toBe("Hoge Ltd.");
    expect(Object.keys(explicit).indexOf("legalName")).toBe(3);
    vi.stubEnv("MW_OFFICIAL_LEGAL_NAME", LEGAL_NAME);
    expect(
      (officialEntityGraph("app", OFFICIAL_SAME_AS, undefined)["@graph"][0] as Node).legalName,
    ).toBe(LEGAL_NAME);
    // An explicit blank is "none", even while the env carries a name.
    expect(officialEntityGraph("app", OFFICIAL_SAME_AS, "  ")["@graph"][0]).not.toHaveProperty(
      "legalName",
    );
  });

  it("carries none of the operator's real-world identifiers, on any node, at any depth", () => {
    vi.stubEnv("MW_OFFICIAL_LEGAL_NAME", LEGAL_NAME);
    for (const self of ["app", "docs"] as const) {
      const keys = keysDeep(officialEntityGraph(self));
      expect(keys.filter((key) => FORBIDDEN_KEYS.includes(key))).toEqual([]);
    }
    // The walk itself is live: a planted forbidden key is seen at depth.
    const planted = { "@graph": [{ provider: { address: "planted" } }] };
    expect(keysDeep(planted).filter((key) => FORBIDDEN_KEYS.includes(key))).toEqual(["address"]);
  });
});

describe("sameAs mirrors the site ledger (AC5)", () => {
  it("emits the ledger's verified rows, exactly the given list otherwise, and omits the key for an empty one", () => {
    expect(OFFICIAL_SAME_AS).toEqual([
      "https://github.com/matchwire",
      "https://github.com/matchwire/matchwire",
    ]);
    for (const self of ["app", "docs"] as const) {
      expect(nodeOf(self, "Organization").sameAs).toEqual(OFFICIAL_SAME_AS);
      const verified = ["https://example.com/profile"];
      const organization = officialEntityGraph(self, verified)["@graph"][0] as Node;
      expect(organization.sameAs).toEqual(verified);
      expect(Object.keys(organization).at(-1)).toBe("sameAs");
      expect(officialEntityGraph(self, [])["@graph"][0]).not.toHaveProperty("sameAs");
    }
  });
});

describe("officialEntityScript (AC6)", () => {
  it("is the graph as JSON with no raw `<`, round-tripping to the same object, legal name included", () => {
    vi.stubEnv("MW_OFFICIAL_LEGAL_NAME", LEGAL_NAME);
    for (const self of ["app", "docs"] as const) {
      const script = officialEntityScript(self);
      expect(script).not.toContain("<");
      expect(script).toContain(`"legalName":"${LEGAL_NAME}"`);
      expect(JSON.parse(script)).toEqual(officialEntityGraph(self));
    }
    expect(officialEntityScript("app", ["https://x.example/<s>"])).not.toContain("<");
    expect(
      (JSON.parse(officialEntityScript("app", ["https://x.example/<s>"]))["@graph"][0] as Node)
        .sameAs,
    ).toEqual(["https://x.example/<s>"]);
    expect(officialEntityScript("app", OFFICIAL_SAME_AS, "<Hoge>")).not.toContain("<");
    vi.stubEnv("MW_OFFICIAL_LEGAL_NAME", "");
    expect(officialEntityScript("app")).not.toContain("legalName");
  });
});
