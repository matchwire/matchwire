import { resetEditionState } from "@matchwire/edition/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EDITION_WEB_BUILD_KEY, editionWebBuildDefine } from "../edition-web-routes";

// Hoisted, so every re-evaluation of the boot module sees these same two spies.
const sentry = vi.hoisted(() => ({
  captureException: vi.fn((_error: unknown, _context?: unknown) => "event-id"),
  captureMessage: vi.fn((_message: string, _context?: unknown) => "event-id"),
}));
vi.mock("@sentry/react-router", () => sentry);

const FIXTURE_URL = new URL("./testing/edition-register-fixture.mjs", import.meta.url).href;
const HOST_FIXTURE_URL = new URL("./testing/edition-host-fixture.mjs", import.meta.url).href;
const REFUSED_KINDS_FIXTURE_URL = new URL(
  "./testing/edition-notification-kinds-refused-fixture.mjs",
  import.meta.url,
).href;
const REFUSED_SCOPES_FIXTURE_URL = new URL(
  "./testing/edition-api-scopes-refused-fixture.mjs",
  import.meta.url,
).href;

let infoSpy: ReturnType<typeof vi.spyOn>;

async function evaluateBootModule(): Promise<typeof import("./edition.server")> {
  vi.resetModules();
  return await import("./edition.server");
}

beforeEach(() => {
  resetEditionState();
  // Default every case to an unset MW_EE_MODULE; the ee cases stub their own.
  vi.stubEnv("MW_EE_MODULE", undefined);
  // And to a build made without an EE web module; the last block stubs its own.
  vi.stubEnv("MW_EDITION_WEB_BUILD", undefined);
  infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
  sentry.captureException.mockClear();
  sentry.captureMessage.mockClear();
});

afterEach(() => {
  resetEditionState();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("edition.server boot", () => {
  it("community: logs exactly one 'edition: community' line when MW_EE_MODULE is unset", async () => {
    await evaluateBootModule();
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith("edition: community");
  });

  it("ee: loads MW_EE_MODULE and logs one line with the module name and version", async () => {
    vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
    await evaluateBootModule();
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith("edition: ee — @matchwire/web-boot-fixture v1.2.3");
  });

  it("re-evaluation (dev HMR) stays a loader no-op: one line per evaluation, no double registration", async () => {
    vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
    await evaluateBootModule();
    await evaluateBootModule();
    expect(infoSpy).toHaveBeenCalledTimes(2);
    expect(infoSpy).toHaveBeenLastCalledWith("edition: ee — @matchwire/web-boot-fixture v1.2.3");
  });
});

describe("edition.server boot — the host services an EE module receives", () => {
  it("reports from register(registry, host) reach @sentry/react-router, once each, with the module's arguments", async () => {
    vi.stubEnv("MW_EE_MODULE", HOST_FIXTURE_URL);
    await evaluateBootModule();
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    const [error, context] = sentry.captureException.mock.calls[0] ?? [];
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("web host fixture: reported exception");
    expect(context).toEqual({
      tags: { source: "web-host-fixture" },
      contexts: { run: { count: 1 } },
    });
    expect(sentry.captureMessage.mock.calls).toEqual([
      [
        "web host fixture: reported message",
        { level: "error", tags: { source: "web-host-fixture" } },
      ],
    ]);
    // The module booted as usual around its reports.
    expect(infoSpy).toHaveBeenCalledExactlyOnceWith(
      "edition: ee — @matchwire/web-host-fixture v1.2.3",
    );
  });

  it("a community boot sends nothing", async () => {
    await evaluateBootModule();
    expect(infoSpy).toHaveBeenCalledExactlyOnceWith("edition: community");
    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it("a module that declares register(registry) only boots and sends nothing", async () => {
    vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
    await evaluateBootModule();
    expect(infoSpy).toHaveBeenCalledExactlyOnceWith(
      "edition: ee — @matchwire/web-boot-fixture v1.2.3",
    );
    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });
});

/**
 * A build made with MW_EE_WEB_MODULE states so (edition-web-build.server.ts),
 * and such a build boots only beside an EE module. The value stubbed here is
 * what the build writes, taken from the writer itself.
 */
describe("edition.server boot — a build that carries an EE module's routes", () => {
  function written(routes: { id: string; path: string; file: string }[]): string {
    const define = editionWebBuildDefine({ MW_EE_WEB_MODULE: "test-ee-web-module" }, routes);
    return JSON.parse(define[EDITION_WEB_BUILD_KEY] ?? "") as string;
  }
  const ONE_ROUTE = [{ id: "test-ee-route", path: "test-ee-route", file: "/test-ee-route.tsx" }];

  it.each([
    ["one route", ONE_ROUTE],
    ["no route at all", []],
  ])(
    "refuses to boot as community when the build was made with a module of %s",
    async (_name, routes) => {
      vi.stubEnv("MW_EDITION_WEB_BUILD", written(routes));
      const boot = evaluateBootModule();
      await expect(boot).rejects.toThrow("MW_EE_WEB_MODULE");
      await expect(boot).rejects.toThrow("Set MW_EE_MODULE to the EE module");
      // The boot stopped before it announced an edition.
      expect(infoSpy).not.toHaveBeenCalled();
    },
  );

  it("boots beside the EE module, with the same single line as any EE boot", async () => {
    vi.stubEnv("MW_EDITION_WEB_BUILD", written(ONE_ROUTE));
    vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
    await evaluateBootModule();
    expect(infoSpy).toHaveBeenCalledExactlyOnceWith(
      "edition: ee — @matchwire/web-boot-fixture v1.2.3",
    );
  });

  it("refuses to boot on a written fact it cannot read, whatever the edition", async () => {
    vi.stubEnv("MW_EDITION_WEB_BUILD", "{routes");
    vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
    await expect(evaluateBootModule()).rejects.toThrow("is not JSON");
  });
});

/**
 * The boot takes an EE module's notification kinds in right after the load.
 * Every boot in this file adds none, which is one state of the vocabulary;
 * a bundle it refuses stops the boot.
 */
describe("edition.server boot — an EE module's notification kinds", () => {
  it("a bundle the vocabulary refuses aborts the boot before any log line, naming the entry", async () => {
    vi.stubEnv("MW_EE_MODULE", REFUSED_KINDS_FIXTURE_URL);
    await expect(evaluateBootModule()).rejects.toThrow(
      /Notification kind addition #1 \("job_published"\): kind is the name of a core kind/,
    );
    expect(infoSpy).not.toHaveBeenCalled();
    const { CORE_NOTIFICATION_KINDS, notificationKinds } = await import("@matchwire/schema");
    expect(notificationKinds()).toEqual([...CORE_NOTIFICATION_KINDS]);
  });

  it("a community boot and a module that adds none have the core kinds", async () => {
    await evaluateBootModule();
    vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
    resetEditionState();
    await evaluateBootModule();
    const { CORE_NOTIFICATION_KINDS, notificationKinds } = await import("@matchwire/schema");
    expect(notificationKinds()).toEqual([...CORE_NOTIFICATION_KINDS]);
  });
});

/**
 * The boot takes an EE module's API scopes in as the next statement. Every
 * boot in this file adds none, which is one state of the vocabulary; a bundle
 * it refuses stops the boot.
 */
describe("edition.server boot — an EE module's API scopes", () => {
  it("a bundle the vocabulary refuses aborts the boot before any log line, naming the entry", async () => {
    vi.stubEnv("MW_EE_MODULE", REFUSED_SCOPES_FIXTURE_URL);
    await expect(evaluateBootModule()).rejects.toThrow(
      /API scope addition #1 \("posting:write"\): scope is a core scope/,
    );
    expect(infoSpy).not.toHaveBeenCalled();
    const { CORE_API_SCOPES, apiScopes } = await import("@matchwire/schema");
    expect(apiScopes()).toEqual([...CORE_API_SCOPES]);
  });

  it("a community boot and a module that adds none have the core scopes on both consents", async () => {
    await evaluateBootModule();
    vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
    resetEditionState();
    await evaluateBootModule();
    const schema = await import("@matchwire/schema");
    expect(schema.apiScopes()).toEqual([...schema.CORE_API_SCOPES]);
    expect(schema.candidateOAuthScopes()).toEqual([...schema.CORE_CANDIDATE_OAUTH_SCOPES]);
    expect(schema.employerOAuthScopes()).toEqual([...schema.CORE_EMPLOYER_OAUTH_SCOPES]);
  });
});

// The boot-log wording contract itself is pinned once, in
// `@matchwire/edition`'s own suite (boot-log.test.ts) — this file asserts the
// wiring: one loader run, one line, through the shared formatter.
