import { resetEditionState } from "@matchwire/edition/testing";
import {
  apiScopeListSchema,
  apiScopes,
  CORE_API_SCOPES,
  CORE_CANDIDATE_OAUTH_SCOPES,
  CORE_EMPLOYER_OAUTH_SCOPES,
  CORE_NOTIFICATION_KINDS,
  candidateOAuthScopes,
  employerOAuthScopes,
  NOTIFICATION_EVENT_VERSION,
  notificationEventSchema,
  notificationKinds,
} from "@matchwire/schema";
import { coreChannels, defaultChannels } from "@matchwire/db";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const sentry = vi.hoisted(() => ({
  captureException: vi.fn((_error: unknown, _context?: unknown) => "event-id"),
  captureMessage: vi.fn((_message: string, _context?: unknown) => "event-id"),
}));
vi.mock("@sentry/node", () => sentry);

import { bootEdition } from "./edition-boot";

/**
 * Boot contract of edition-boot.ts (ADR-0037, ADR-0131): one awaited loader
 * run and exactly one edition line per call — `edition: community` with no EE
 * configured, or the module name and version when MW_EE_MODULE loaded. Each
 * case runs against a reset global edition state and stubbed env (ADR-0125 —
 * pin what assertions depend on explicitly). The wording itself is pinned in
 * `@matchwire/edition`'s boot-log.test.ts; this file asserts the wiring
 * `server.ts` awaits before `listen` — the one line, and that the host
 * services an EE module receives are connected to this app's Sentry SDK
 * (mocked here; what the services do with a report is pinned in
 * `@matchwire/edition`'s host.test.ts).
 */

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
const REFUSED_CHANNELS_FIXTURE_URL = new URL(
  "./testing/edition-notification-channels-refused-fixture.mjs",
  import.meta.url,
).href;
const CHANNELS_FIXTURE_URL = new URL(
  "./testing/edition-notification-channels-fixture.mjs",
  import.meta.url,
).href;

let infoSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  resetEditionState();
  // Default every case to an unset MW_EE_MODULE; the ee cases stub their own.
  vi.stubEnv("MW_EE_MODULE", undefined);
  infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
  sentry.captureException.mockClear();
  sentry.captureMessage.mockClear();
});

afterEach(() => {
  resetEditionState();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("bootEdition", () => {
  it("a broken MW_EE_MODULE aborts the boot before any log line (never a silent community fallback)", async () => {
    vi.stubEnv("MW_EE_MODULE", "./does-not-exist.mjs");
    await expect(bootEdition()).rejects.toThrow(/MW_EE_MODULE/);
    expect(infoSpy).not.toHaveBeenCalled();
  });

  it("re-invocation stays a loader no-op: one line per call, no double registration", async () => {
    vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
    await bootEdition();
    await bootEdition();
    expect(infoSpy).toHaveBeenCalledTimes(2);
    expect(infoSpy).toHaveBeenLastCalledWith(
      "edition: ee — @matchwire/backend-boot-fixture v1.2.3",
    );
  });
});

describe("bootEdition — the host services an EE module receives", () => {
  it("reports from register(registry, host) reach @sentry/node, once each, with the module's arguments", async () => {
    vi.stubEnv("MW_EE_MODULE", HOST_FIXTURE_URL);
    await bootEdition();
    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    const [error, context] = sentry.captureException.mock.calls[0] ?? [];
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe("backend host fixture: reported exception");
    expect(context).toEqual({
      tags: { source: "backend-host-fixture" },
      contexts: { run: { count: 1 } },
    });
    expect(sentry.captureMessage.mock.calls).toEqual([
      [
        "backend host fixture: reported message",
        { level: "error", tags: { source: "backend-host-fixture" } },
      ],
    ]);
    // The module booted as usual around its reports.
    expect(infoSpy).toHaveBeenCalledExactlyOnceWith(
      "edition: ee — @matchwire/backend-host-fixture v1.2.3",
    );
  });

  it("a community boot sends nothing", async () => {
    await bootEdition();
    expect(infoSpy).toHaveBeenCalledExactlyOnceWith("edition: community");
    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it("a module that declares register(registry) only boots and sends nothing", async () => {
    vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
    await bootEdition();
    expect(infoSpy).toHaveBeenCalledExactlyOnceWith(
      "edition: ee — @matchwire/backend-boot-fixture v1.2.3",
    );
    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });
});

/**
 * Every boot in this file adds no notification kind, which is one state: the
 * core vocabulary. The boot that adds one is ./edition-boot-notification-kinds.test.ts.
 */
describe("bootEdition — the notification kinds", () => {
  const addedKindEvent = () => ({
    schemaVersion: NOTIFICATION_EVENT_VERSION,
    addressedTo: "staff",
    kind: "test_ee_kind",
    organizationId: crypto.randomUUID(),
    recipientToken: crypto.randomUUID(),
    subject: { kind: "job", ref: crypto.randomUUID() },
    occurredAt: new Date(),
  });

  it("a community boot has the core kinds and refuses an event of a kind nobody added", async () => {
    await bootEdition();
    expect(notificationKinds()).toEqual([...CORE_NOTIFICATION_KINDS]);
    expect(notificationEventSchema.safeParse(addedKindEvent()).success).toBe(false);
    // Not vacuous: the same event with a core kind passes.
    expect(
      notificationEventSchema.safeParse({ ...addedKindEvent(), kind: "job_published" }).success,
    ).toBe(true);
  });

  it("a module that adds no kind has the core kinds too", async () => {
    vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
    await bootEdition();
    expect(notificationKinds()).toEqual([...CORE_NOTIFICATION_KINDS]);
  });

  it("a bundle the vocabulary refuses aborts the boot before any log line, naming the entry, and adds nothing", async () => {
    vi.stubEnv("MW_EE_MODULE", REFUSED_KINDS_FIXTURE_URL);
    await expect(bootEdition()).rejects.toThrow(
      /Notification kind addition #1 \("job_published"\): kind is the name of a core kind/,
    );
    expect(infoSpy).not.toHaveBeenCalled();
    // The valid first entry of that bundle was not kept either.
    expect(notificationKinds()).toEqual([...CORE_NOTIFICATION_KINDS]);
  });
});

/**
 * Every boot in this file adds no API scope either, which is one state: the
 * core vocabulary. The boot that adds one is ./edition-boot-api-scopes.test.ts.
 */
describe("bootEdition — the API scopes", () => {
  it("a community boot has the core scopes and refuses to mint a scope nobody added", async () => {
    await bootEdition();
    expect(apiScopes()).toEqual([...CORE_API_SCOPES]);
    expect(candidateOAuthScopes()).toEqual([...CORE_CANDIDATE_OAUTH_SCOPES]);
    expect(employerOAuthScopes()).toEqual([...CORE_EMPLOYER_OAUTH_SCOPES]);
    expect(apiScopeListSchema.safeParse(["test_ee:read"]).success).toBe(false);
    // Not vacuous: a core scope in the same list shape passes.
    expect(apiScopeListSchema.safeParse(["search:read"]).success).toBe(true);
  });

  it("a module that adds no scope has the core scopes too", async () => {
    vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
    await bootEdition();
    expect(apiScopes()).toEqual([...CORE_API_SCOPES]);
  });

  it("a bundle the vocabulary refuses aborts the boot before any log line, naming the entry, and adds nothing", async () => {
    vi.stubEnv("MW_EE_MODULE", REFUSED_SCOPES_FIXTURE_URL);
    await expect(bootEdition()).rejects.toThrow(
      /API scope addition #1 \("posting:write"\): scope is a core scope/,
    );
    expect(infoSpy).not.toHaveBeenCalled();
    // The valid first entry of that bundle was not kept either.
    expect(apiScopes()).toEqual([...CORE_API_SCOPES]);
  });
});

describe("bootEdition — the notification channels", () => {
  it("community: every fire point's default is the core list itself", async () => {
    await bootEdition();
    expect(defaultChannels()).toBe(coreChannels());
    expect(defaultChannels().map((channel) => channel.name)).toEqual([
      "in_app",
      "email",
      "push",
      "person_webhook",
      "sms",
    ]);
  });

  it("an EE module that adds a channel under the free name: six, the module's last", async () => {
    vi.stubEnv("MW_EE_MODULE", CHANNELS_FIXTURE_URL);
    await bootEdition();
    expect(defaultChannels()).not.toBe(coreChannels());
    expect(defaultChannels().map((channel) => channel.name)).toEqual([
      ...coreChannels().map((channel) => channel.name),
      "webhook",
    ]);
    expect(infoSpy).toHaveBeenCalledExactlyOnceWith(
      "edition: ee — @matchwire/backend-notification-channels-fixture v1.2.3",
    );
  });

  it("an EE module that adds no channel: the core list itself", async () => {
    vi.stubEnv("MW_EE_MODULE", FIXTURE_URL);
    await bootEdition();
    expect(defaultChannels()).toBe(coreChannels());
  });

  it("a bundle the data layer refuses aborts the boot before any log line, naming the entry", async () => {
    vi.stubEnv("MW_EE_MODULE", REFUSED_CHANNELS_FIXTURE_URL);
    await expect(bootEdition()).rejects.toThrow(
      /Notification channel slot "notification-channels" registers "email" \(item 0\), a name a core channel takes/,
    );
    expect(infoSpy).not.toHaveBeenCalled();
  });
});
