import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  findNonDbWriterGaps,
  NON_DB_PII_STORE_CLASSIFICATION,
  referencesNonDbStoreClient,
  scanNonDbStoreWriters,
} from "./non-db-erasure-coverage";
import { generatedNames } from "./testing/generated-names";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");

// Read during collection so filesystem latency stays outside each test's timeout.
const REAL_NON_DB_STORE_WRITERS = scanNonDbStoreWriters(REPO_ROOT, generatedNames());

describe("NON_DB_PII_STORE_CLASSIFICATION", () => {
  it("carries exactly the classified stores with their argued postures", () => {
    const postures = Object.fromEntries(
      Object.entries(NON_DB_PII_STORE_CLASSIFICATION).map(([store, entry]) => [
        store,
        entry.posture,
      ]),
    );
    expect(postures).toEqual({
      s3_import_objects: "erased_in_erase_person",
      s3_avatar_objects: "erased_in_erase_person",
      s3_org_import_objects: "no_person_data",
      redis_auth_rate_limit: "ttl_bounded_residual",
      redis_app_rate_limit: "ttl_bounded_residual",
      langfuse_otlp_traces: "operational_retention",
      sentry_events: "operational_retention",
      anthropic_messages_api: "operational_retention",
      openai_embeddings_api: "operational_retention",
      twilio_messages_api: "erased_by_queued_job",
      smtp_provider_mail_log: "operational_retention",
      web_push_services: "operational_retention",
      tei_self_hosted_inference: "unwired_no_writes",
      postgres_backups: "operational_retention",
    });
  });

  it("anthropic_messages_api's rationale names every sent data kind (privacy policy art. 6 backing)", () => {
    const entry = NON_DB_PII_STORE_CLASSIFICATION.anthropic_messages_api;
    expect(entry).toBeDefined();
    for (const kind of [
      "profile",
      "job posting",
      "brief",
      "message",
      "private condition",
      "imported-document extraction",
    ]) {
      expect(entry?.rationale, `rationale must name the sent data kind "${kind}"`).toContain(kind);
    }
  });

  it("tei_self_hosted_inference records the absence of production callers for self-hosted inference in its rationale and in ADR-0092", () => {
    const entry = NON_DB_PII_STORE_CLASSIFICATION.tei_self_hosted_inference;
    expect(entry).toBeDefined();
    // The ruling's three legs: the measured absence of callers, the seat
    // where the fresh-posture question is decided (the first wiring PR),
    // and the self-hosted design that motivated the question at all.
    for (const term of ["zero production callers", "self-hosted inference design"]) {
      expect(entry?.rationale, `rationale must carry "${term}"`).toContain(term);
    }
    const adr = readFileSync(
      join(
        REPO_ROOT,
        "docs/decisions",
        "0092-person-erasure-is-a-classified-registry-gated-organization-scoped-choke-point-with-json-resume-self-export.md",
      ),
      "utf-8",
    );
    for (const term of [
      "@ai-sdk/openai",
      "tei_self_hosted_inference",
      "zero production callers",
      "The first PR to use the client in production must assess retention",
    ]) {
      expect(adr, `ADR-0092 must record "${term}"`).toContain(term);
    }
  });

  it("every entry states its store, rationale, and existing writer files", () => {
    for (const [store, entry] of Object.entries(NON_DB_PII_STORE_CLASSIFICATION)) {
      expect(entry.store.length, `${store} must describe its store`).toBeGreaterThan(0);
      expect(entry.rationale.length, `${store} must argue its posture`).toBeGreaterThan(0);
      for (const writer of entry.writers) {
        expect(existsSync(join(REPO_ROOT, writer)), `${store} writer ${writer} must exist`).toBe(
          true,
        );
      }
    }
  });
});

function expectOpenAiImportsDetected() {
  expect(referencesNonDbStoreClient('import { openai } from "@ai-sdk/openai";')).toBe(true);
  expect(referencesNonDbStoreClient('import { createOpenAI } from "@ai-sdk/openai";')).toBe(true);
  expect(referencesNonDbStoreClient('const o = await import("@ai-sdk/openai");')).toBe(true);
}

describe("referencesNonDbStoreClient", () => {
  it("detects value imports of every scanned client module", () => {
    expect(referencesNonDbStoreClient('import { uploadFile } from "@matchwire/storage";')).toBe(
      true,
    );
    expect(
      referencesNonDbStoreClient('import { getRedis, isCacheEnabled } from "@matchwire/cache";'),
    ).toBe(true);
    // A direct @upstash/redis import cannot bypass the @matchwire/cache choke.
    expect(referencesNonDbStoreClient('import { Redis } from "@upstash/redis";')).toBe(true);
    // A direct Anthropic provider import cannot bypass the modelFor choke.
    expect(referencesNonDbStoreClient('import { anthropic } from "@ai-sdk/anthropic";')).toBe(true);
    expect(referencesNonDbStoreClient('const a = await import("@ai-sdk/anthropic");')).toBe(true);
    // A direct OpenAI provider import cannot merge without a ledger ruling.
    expectOpenAiImportsDetected();
    expect(referencesNonDbStoreClient('const s = await import("@matchwire/storage");')).toBe(true);
    expect(referencesNonDbStoreClient('export { deleteFile } from "@matchwire/storage";')).toBe(
      true,
    );
    // A direct SMS-tap import cannot merge without the twilio_messages_api
    // entry being revisited.
    expect(referencesNonDbStoreClient('import { sendSms } from "@matchwire/sms";')).toBe(true);
    expect(referencesNonDbStoreClient('const m = await import("@matchwire/sms");')).toBe(true);
  });

  it("ignores the one cache entry that reaches no client, and no other subpath of the package", () => {
    const importing = (specifier: string) => `import { x } from "${specifier}";`;
    expect(referencesNonDbStoreClient(importing("@matchwire/cache/client-address"))).toBe(false);
    expect(referencesNonDbStoreClient(importing("@matchwire/cache/client-address/x"))).toBe(true);
    expect(referencesNonDbStoreClient(importing("@matchwire/cache/redis"))).toBe(true);
    // Beside an import that does reach one, the file is a writer.
    expect(
      referencesNonDbStoreClient(
        `${importing("@matchwire/cache/client-address")}\n${importing("@matchwire/cache")}`,
      ),
    ).toBe(true);
  });

  it("ignores type-only imports and unrelated modules", () => {
    expect(
      referencesNonDbStoreClient(
        'import type { RateLimiter, RateLimitResponse } from "@matchwire/cache";',
      ),
    ).toBe(false);
    expect(referencesNonDbStoreClient('import { z } from "zod";')).toBe(false);
    expect(referencesNonDbStoreClient('import { persons } from "@matchwire/db";')).toBe(false);
    // Substring modules must not match ("@matchwire/cache-utils" is not the client).
    expect(referencesNonDbStoreClient('import { x } from "@matchwire/cache-utils";')).toBe(false);
    expect(
      referencesNonDbStoreClient(
        'import type { AnthropicProviderOptions } from "@ai-sdk/anthropic";',
      ),
    ).toBe(false);
    expect(referencesNonDbStoreClient('import { y } from "@ai-sdk/anthropic-foo";')).toBe(false);
    expect(
      referencesNonDbStoreClient('import type { OpenAIProviderOptions } from "@ai-sdk/openai";'),
    ).toBe(false);
    expect(referencesNonDbStoreClient('import { y } from "@ai-sdk/openai-foo";')).toBe(false);
    expect(referencesNonDbStoreClient('import type { SmsSpendStore } from "@matchwire/sms";')).toBe(
      false,
    );
    expect(referencesNonDbStoreClient('import { x } from "@matchwire/sms-foo";')).toBe(false);
    // The provider-agnostic `ai` package is deliberately NOT scanned — it
    // cannot reach Anthropic without an @ai-sdk/anthropic import somewhere.
    expect(referencesNonDbStoreClient('import { generateText } from "ai";')).toBe(false);
  });
});

describe("findNonDbWriterGaps", () => {
  const classification = {
    some_store: {
      posture: "ttl_bounded_residual",
      store: "fixture store",
      rationale: "fixture",
      writers: ["apps/web/app/declared.server.ts"],
    },
  } as const;

  it("fails an UNDECLARED file that imports a store client", () => {
    const gaps = findNonDbWriterGaps(
      ["apps/web/app/declared.server.ts", "apps/web/app/rogue.server.ts"],
      { ...classification },
    );
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({
      file: "apps/web/app/rogue.server.ts",
      kind: "undeclared_writer",
    });
  });

  it("fails a STALE declaration whose file no longer imports a client", () => {
    const gaps = findNonDbWriterGaps([], { ...classification });
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({
      file: "apps/web/app/declared.server.ts",
      kind: "stale_writer",
    });
  });

  it("passes when scan and declarations agree", () => {
    expect(findNonDbWriterGaps(["apps/web/app/declared.server.ts"], { ...classification })).toEqual(
      [],
    );
  });
});

describe("real repo scan (the PR gate)", () => {
  it("the scan leaves a writer under a generated name alone, at an app's root and inside a package, and reads one beside it", () => {
    const root = mkdtempSync(join(tmpdir(), "non-db-store-writers-"));
    const plant = (path: string) => {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), 'import { putObject } from "@matchwire/storage";\n');
    };
    try {
      for (const name of generatedNames().directories) {
        plant(`apps/web/${name}/app/writer.ts`);
        plant(`packages/jobs/src/${name}/writer.ts`);
      }
      plant("apps/web/app/distribution/writer.ts");
      expect(scanNonDbStoreWriters(root, generatedNames())).toEqual([
        "apps/web/app/distribution/writer.ts",
      ]);
      const unpruned = scanNonDbStoreWriters(root, { directories: new Set(), files: new Set() });
      expect(unpruned.length).toBe(1 + 2 * generatedNames().directories.size);
      // …and a file is left alone by its name as well.
      const byFile = { directories: new Set<string>(), files: new Set(["writer.ts"]) };
      expect(scanNonDbStoreWriters(root, byFile)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("every DB-external store-client import in apps/ + packages/ is a declared writer, and none is stale", () => {
    const gaps = findNonDbWriterGaps(REAL_NON_DB_STORE_WRITERS);
    expect(gaps, gaps.map((gap) => `${gap.file}: [${gap.kind}] ${gap.detail}`).join("\n")).toEqual(
      [],
    );
  });
});
