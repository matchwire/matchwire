import {
  getOrgMembership,
  type ResolvedCredential,
  resolveOAuthAccessToken,
  resolveStaffOAuthAccessToken,
} from "@matchwire/db";
import { ensureWorkerSchema } from "@matchwire/jobs";
import {
  type BearerKeyResolution,
  bearerKeyExtensionSlot,
  type EditionRegistry,
  editionMetadataSlot,
  getEdition,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneBearerKeyExtension,
  resetEditionState,
} from "@matchwire/edition/testing";
import {
  apiScopes,
  CORE_API_SCOPES,
  CORE_NOTIFICATION_KINDS,
  notificationKinds,
} from "@matchwire/schema";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
  SERVER_INFO_META_KEY,
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { listNotificationDeliveriesTool } from "./notification-tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MCP_SERVER_WEBSITE_URL } from "./branding";
import { EVALUATOR_INSTRUCTIONS } from "./instructions";
import { resolveStdioLocale, startStdio } from "./stdio";
import { restoreCommunityEdition } from "./testing/paused-organizations";
import { productTools } from "./tools";

vi.mock("@matchwire/db", () => ({
  getDb: vi.fn(() => ({}) as never),
  resolveOAuthAccessToken: vi.fn(async () => null),
  resolveStaffOAuthAccessToken: vi.fn(async () => null),
  // The roster read a start makes for a bound employer credential.
  getOrgMembership: vi.fn(async () => null),
  // Referenced at module-evaluation time by the tool registry.
  SAVED_SEARCH_LIMIT: 50,
  // Referenced at module-evaluation time by the report tools' jobIds input.
  JOB_POSTING_KEYED_FETCH_MAX_IDS: 500,
  // Referenced at module-evaluation time by the match-note draft job
  // (`@matchwire/jobs`, which stdio's worker schema import pulls in).
  MATCH_ROUND_SIZE: 20,
}));
// The worker queue schema stdio guarantees before the first write tool: a
// database call, faked so a start can reach `createMcpServer` in this lane.
vi.mock("@matchwire/jobs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/jobs")>()),
  ensureWorkerSchema: vi.fn(async () => {}),
}));
// Keep the SDK and the production admission check. Replace only the wire.
let wire: StdioServerTransport;
const sent: unknown[] = [];
const transportStarted = vi.fn();
const transportClosed = vi.fn();
beforeEach(() => {
  sent.length = 0;
  vi.spyOn(StdioServerTransport.prototype, "start").mockImplementation(async function (
    this: StdioServerTransport,
  ) {
    wire = this;
    transportStarted();
  });
  vi.spyOn(StdioServerTransport.prototype, "send").mockImplementation(async (message) => {
    sent.push(message);
  });
  vi.spyOn(StdioServerTransport.prototype, "close").mockImplementation(async () => {
    transportClosed();
    wire.onclose?.();
  });
});
afterEach(() => {
  vi.restoreAllMocks();
});

function send(id: number, method: string, params: Record<string, unknown>) {
  wire.onmessage?.({ jsonrpc: "2.0", id, method, params });
}

async function ask(id: number, method: string, params: Record<string, unknown>) {
  send(id, method, params);
  return vi.waitFor(() => {
    const answer = sent.find((message) => (message as { id: number }).id === id);
    expect(answer).toBeDefined();
    return answer as { result: Record<string, unknown> & { tools?: { name: string }[] } };
  });
}

/**
 * Stdio resolves `MW_API_KEY` through the same credential
 * choke point as HTTP and fails fast — deny-by-default, an unscoped server
 * never starts. (The happy path over a real credential is covered by the
 * backend integration suite; connecting a real stdio transport in a unit
 * test would capture the process's stdio.)
 */
describe("startStdio credential enforcement", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  it("fails fast when MW_API_KEY is unset or empty, before touching any transport", async () => {
    vi.stubEnv("MW_API_KEY", "");
    await expect(startStdio()).rejects.toThrow(/MW_API_KEY is not set/);
    expect(vi.mocked(resolveOAuthAccessToken)).not.toHaveBeenCalled();
    expect(transportStarted).not.toHaveBeenCalled();
  });

  it("fails fast when MW_API_KEY does not resolve to a live credential", async () => {
    vi.stubEnv("MW_API_KEY", "revoked-or-unknown-secret");
    await expect(startStdio()).rejects.toThrow(/did not resolve to a live credential/);
    expect(vi.mocked(resolveOAuthAccessToken)).toHaveBeenCalledTimes(1);
    expect(transportStarted).not.toHaveBeenCalled();
  });

  it.each(["en", "ja", "zh-Hans", "zh-Hant"] as const)("accepts MW_MCP_LOCALE=%s", (locale) => {
    expect(resolveStdioLocale(locale)).toBe(locale);
  });

  it.each(["fr", "es", "zh-TW"])("rejects non-canonical MW_MCP_LOCALE=%s", (locale) => {
    expect(() => resolveStdioLocale(locale)).toThrow(/MW_MCP_LOCALE must be one of/);
  });

  it("defaults an absent or empty MW_MCP_LOCALE to en", () => {
    expect(resolveStdioLocale(undefined)).toBe("en");
    expect(resolveStdioLocale("")).toBe("en");
  });

  it("rejects an unsupported MW_MCP_LOCALE before credential or transport work", async () => {
    vi.stubEnv("MW_MCP_LOCALE", "de");
    vi.stubEnv("MW_API_KEY", "unit-secret");
    await expect(startStdio()).rejects.toThrow(/MW_MCP_LOCALE must be one of/);
    expect(vi.mocked(resolveOAuthAccessToken)).not.toHaveBeenCalled();
  });
});

const HOST_FIXTURE_URL = new URL("./testing/edition-host-fixture.mjs", import.meta.url).href;

type ConsoleMethod = {
  [K in keyof Console]: Console[K] extends (...args: never[]) => unknown ? K : never;
}[keyof Console];

/**
 * stdio initializes no error tracker and passes no host to the loader, so an
 * EE module's reports take the loader's default. Standard output is the
 * JSON-RPC wire here: whatever the module reports must stay off it.
 */
describe("startStdio — an EE module's host services", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    // Back to the decided community edition the setup file gave this file.
    await restoreCommunityEdition();
  });

  it("every host method writes to standard error and none to standard output", async () => {
    resetEditionState();
    vi.stubEnv("MW_EE_MODULE", HOST_FIXTURE_URL);
    // The start stops right after the edition boot, before any transport.
    vi.stubEnv("MW_API_KEY", "");
    const stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // Every other console method, read off the object rather than spelled, so
    // a write through `console.dir` is caught like one through `console.log`.
    const others = (Object.keys(console) as ConsoleMethod[]).filter(
      (name) => typeof console[name] === "function" && name !== "error" && name !== "warn",
    );
    expect(others).toEqual(expect.arrayContaining(["log", "info", "debug", "dir", "table"]));
    const silent = others.map((name) => vi.spyOn(console, name).mockImplementation(() => {}));

    await expect(startStdio()).rejects.toThrow(/MW_API_KEY is not set/);

    // Not vacuous: the fixture really loaded and its register ran.
    expect(getEdition()).toBe("ee");
    expect(error.mock.calls).toEqual([
      [
        expect.objectContaining({ message: "stdio host fixture: reported exception" }),
        { tags: { source: "stdio-host-fixture" } },
      ],
      ["stdio host fixture: reported error message", { level: "error" }],
      ["stdio host fixture: failed"],
    ]);
    expect(warn.mock.calls).toEqual([
      ["stdio host fixture: reported message", { level: "info" }],
      ["stdio host fixture: warned"],
    ]);
    expect(stdout).not.toHaveBeenCalled();
    for (const spy of silent) expect(spy).not.toHaveBeenCalled();
  });
});

const REFUSED_KINDS_FIXTURE_URL = new URL(
  "./testing/edition-notification-kinds-refused-fixture.mjs",
  import.meta.url,
).href;

/**
 * stdio takes an EE module's notification kinds in right after the edition
 * load, like the HTTP host's boot. Every start in this file adds none, which
 * is one state of the vocabulary; a bundle it refuses stops the start.
 */
describe("startStdio — an EE module's notification kinds", () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
    await restoreCommunityEdition();
  });

  it("a bundle the vocabulary refuses aborts the start before any credential work, naming the entry", async () => {
    resetEditionState();
    vi.clearAllMocks();
    vi.stubEnv("MW_EE_MODULE", REFUSED_KINDS_FIXTURE_URL);
    vi.stubEnv("MW_API_KEY", "unit-secret");
    await expect(startStdio()).rejects.toThrow(
      /Notification kind addition #1 \("job_published"\): kind is the name of a core kind/,
    );
    // Not vacuous: the module loaded; the start stopped at its bundle.
    expect(getEdition()).toBe("ee");
    expect(vi.mocked(resolveOAuthAccessToken)).not.toHaveBeenCalled();
    expect(notificationKinds()).toEqual([...CORE_NOTIFICATION_KINDS]);
  });

  it("a start with no module installs nothing and goes on to the credential", async () => {
    resetEditionState();
    vi.stubEnv("MW_EE_MODULE", undefined);
    vi.stubEnv("MW_API_KEY", "");
    await expect(startStdio()).rejects.toThrow(/MW_API_KEY is not set/);
    expect(notificationKinds()).toEqual([...CORE_NOTIFICATION_KINDS]);
  });
});

const REFUSED_SCOPES_FIXTURE_URL = new URL(
  "./testing/edition-api-scopes-refused-fixture.mjs",
  import.meta.url,
).href;

/**
 * stdio takes an EE module's API scopes in as the next statement after its
 * notification kinds. Every start in this file adds none, which is one state
 * of the vocabulary; a bundle it refuses stops the start.
 */
describe("startStdio — an EE module's API scopes", () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
    await restoreCommunityEdition();
  });

  it("a bundle the vocabulary refuses aborts the start before any credential work, naming the entry", async () => {
    resetEditionState();
    vi.clearAllMocks();
    vi.stubEnv("MW_EE_MODULE", REFUSED_SCOPES_FIXTURE_URL);
    vi.stubEnv("MW_API_KEY", "unit-secret");
    await expect(startStdio()).rejects.toThrow(
      /API scope addition #1 \("posting:write"\): scope is a core scope/,
    );
    // Not vacuous: the module loaded; the start stopped at its bundle.
    expect(getEdition()).toBe("ee");
    expect(vi.mocked(resolveOAuthAccessToken)).not.toHaveBeenCalled();
    expect(apiScopes()).toEqual([...CORE_API_SCOPES]);
  });

  it("a start with no module installs nothing and goes on to the credential", async () => {
    resetEditionState();
    vi.stubEnv("MW_EE_MODULE", undefined);
    vi.stubEnv("MW_API_KEY", "");
    await expect(startStdio()).rejects.toThrow(/MW_API_KEY is not set/);
    expect(apiScopes()).toEqual([...CORE_API_SCOPES]);
  });
});

const REFUSED_TOOL_SCOPE_FIXTURE_URL = new URL(
  "./testing/edition-tool-scope-refused-fixture.mjs",
  import.meta.url,
).href;

describe("startStdio — an EE module's tool bundle", () => {
  afterEach(async () => {
    vi.unstubAllEnvs();
    await restoreCommunityEdition();
  });

  it("a tool that requires a scope the process does not have aborts the start after the credential, before the transport, naming the entry", async () => {
    resetEditionState();
    vi.clearAllMocks();
    vi.stubEnv("MW_EE_MODULE", REFUSED_TOOL_SCOPE_FIXTURE_URL);
    vi.stubEnv("MW_API_KEY", "unit-secret");
    // The fixture module registers no key slot, so the credential comes
    // through the candidate OAuth store; the realm is the credential's.
    vi.mocked(resolveOAuthAccessToken).mockResolvedValueOnce({
      organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      identity: { kind: "api", credentialId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
      subjectToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      scopes: ["*"],
      personId: null,
      realm: "employer",
    });
    await expect(startStdio()).rejects.toThrow(
      /MCP tool slot "mcp-tools" carries a tool that requires a scope this process does not have \(item 0, "test-ee-tool"\): "test_missing:read" on the employer face/,
    );
    // Not vacuous: the module loaded, the credential resolved, the queue
    // schema was guaranteed — the start stopped at the composition, the last
    // step before the transport.
    expect(getEdition()).toBe("ee");
    expect(vi.mocked(resolveOAuthAccessToken)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ensureWorkerSchema)).toHaveBeenCalledTimes(1);
    expect(apiScopes()).toEqual([...CORE_API_SCOPES]);
  });
});

const RESOLVED_KEY: BearerKeyResolution = {
  organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  subjectToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  scopes: ["*"],
  personId: null,
  credentialId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
};
const OAUTH_CREDENTIAL: ResolvedCredential = {
  identity: null,
  subjectToken: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  scopes: ["search:read"],
  personId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
  realm: "candidate",
};

/**
 * `MW_API_KEY` resolves through the same seam as HTTP: the
 * edition's Bearer key slot first, then the OAuth stores. A module that holds
 * a key store lets the operator start with a key; community holds none, so a
 * key is a miss and only an OAuth access token starts the server.
 */
describe("startStdio — the edition's Bearer key slot", () => {
  beforeEach(() => {
    // The mocks' call histories are file-wide; this describe counts them.
    vi.clearAllMocks();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
    await restoreCommunityEdition();
  });

  it("a module's key answers the start: the slot is asked the secret, the OAuth stores are not, and the transport starts", async () => {
    const keys = oneBearerKeyExtension(({ secret }) =>
      secret === "unit-secret" ? RESOLVED_KEY : null,
    );
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(bearerKeyExtensionSlot, keys);
    });
    vi.stubEnv("MW_API_KEY", "unit-secret");
    await expect(startStdio()).resolves.toBeUndefined();
    expect(keys.calls).toEqual([{ secret: "unit-secret" }]);
    expect(vi.mocked(resolveOAuthAccessToken)).not.toHaveBeenCalled();
    expect(vi.mocked(ensureWorkerSchema)).toHaveBeenCalledTimes(1);
    expect(transportStarted).toHaveBeenCalledTimes(1);
  });

  it("community: the same secret is a miss and the start fails, while an OAuth access token still starts the server", async () => {
    vi.stubEnv("MW_API_KEY", "unit-secret");
    await expect(startStdio()).rejects.toThrow(/did not resolve to a live credential/);
    expect(vi.mocked(resolveOAuthAccessToken)).toHaveBeenCalledWith(
      expect.anything(),
      "unit-secret",
    );
    expect(transportStarted).not.toHaveBeenCalled();
    vi.mocked(resolveOAuthAccessToken).mockResolvedValueOnce(OAUTH_CREDENTIAL);
    await expect(startStdio()).resolves.toBeUndefined();
    expect(transportStarted).toHaveBeenCalledTimes(1);
  });
});

describe("startStdio — requests on a running connection", () => {
  beforeEach(() => {
    vi.stubEnv("MW_API_KEY", "unit-secret");
    vi.clearAllMocks();
  });
  afterEach(async () => {
    await restoreCommunityEdition();
    vi.mocked(resolveOAuthAccessToken).mockReset();
    vi.mocked(resolveStaffOAuthAccessToken).mockReset();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  const ENVELOPE = {
    [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
    [CLIENT_INFO_META_KEY]: { name: "unit", version: "0" },
    [CLIENT_CAPABILITIES_META_KEY]: {},
  };

  const clients = [
    [
      "an older client",
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "unit", version: "0" },
      },
      { protocolVersion: "2025-06-18", serverInfo: { websiteUrl: MCP_SERVER_WEBSITE_URL } },
      {},
    ],
    [
      "a client of revision 2026-07-28",
      "server/discover",
      { _meta: ENVELOPE },
      {
        supportedVersions: ["2026-07-28"],
        _meta: { [SERVER_INFO_META_KEY]: { websiteUrl: MCP_SERVER_WEBSITE_URL } },
      },
      { _meta: ENVELOPE },
    ],
  ] as const;

  it.each(clients)(
    "reads the roster once at start and greets %s in the evaluator seat as that seat",
    async (_label, method, params, revision, meta) => {
      vi.stubEnv("MW_PUBLIC_WEB_URL", undefined);
      vi.mocked(resolveStaffOAuthAccessToken).mockResolvedValue({
        organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        identity: null,
        subjectToken: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
        scopes: ["evaluation:read"],
        personId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
        realm: "employer",
      } as ResolvedCredential);
      vi.mocked(getOrgMembership).mockResolvedValueOnce({ role: "evaluator" } as never);
      await expect(startStdio()).resolves.toBeUndefined();
      expect(await ask(1, method, params)).toMatchObject({
        result: {
          ...revision,
          instructions: EVALUATOR_INSTRUCTIONS,
          // No listing changes while the process runs, so no notice is promised.
          capabilities: { tools: { listChanged: false } },
        },
      });
      const { tools } = (await ask(2, "tools/list", meta)).result;
      expect(tools?.map((tool) => tool.name).sort()).toEqual(
        productTools
          .filter((tool) => tool.evaluatorSeat === true)
          .map((tool) => tool.name)
          .sort(),
      );
      // Without its arguments: a tool's own answer, which needs no database.
      const called = await ask(3, "tools/call", {
        name: "get_evaluation_request",
        arguments: {},
        ...meta,
      });
      expect(called.result).toMatchObject({ isError: true });
      expect(vi.mocked(getOrgMembership)).toHaveBeenCalledTimes(1);
    },
  );

  const token: ResolvedCredential = { ...OAUTH_CREDENTIAL, scopes: ["notification:read"] };
  const call = { name: "list_notification_deliveries", arguments: {} };
  const watchHandler = () =>
    vi
      .spyOn(listNotificationDeliveriesTool, "handler")
      .mockResolvedValue({ deliveries: [], nextCursor: null });

  it.each(clients)(
    "stops %s before dispatch after revocation or expiry",
    async (_label, method, params, _revision, meta) => {
      const handler = watchHandler();
      const store = vi.fn(() => true);
      if (method === "initialize") {
        await loadInlineEdition((registry) => {
          registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
          registry.register(
            bearerKeyExtensionSlot,
            oneBearerKeyExtension(({ secret }) =>
              secret === "unit-secret" && store() ? RESOLVED_KEY : null,
            ),
          );
        });
      } else {
        vi.mocked(resolveOAuthAccessToken).mockImplementation(async (_db, secret) =>
          secret === "unit-secret" && store() ? token : null,
        );
      }
      await startStdio();
      expect((await ask(1, method, params)).result).toBeDefined();
      if (method === "initialize") {
        wire.onmessage?.({ jsonrpc: "2.0", method: "notifications/initialized" });
      }
      expect((await ask(2, "tools/list", meta)).result.tools).toBeDefined();
      expect((await ask(3, "tools/list", meta)).result.tools).toBeDefined();
      expect((await ask(4, "tools/call", { ...call, ...meta })).result).toMatchObject({
        structuredContent: { deliveries: [], nextCursor: null },
      });
      expect(handler).toHaveBeenCalledTimes(1);
      store.mockReturnValue(false);
      send(5, "tools/call", { ...call, ...meta });
      await vi.waitFor(() => expect(transportClosed).toHaveBeenCalledTimes(1));
      expect(handler).toHaveBeenCalledTimes(1);
      expect(sent).toHaveLength(4);
      expect(store).toHaveBeenCalledTimes(6);
    },
  );

  it.each(["caller", "scopes", "lookup error"])(
    "refuses the first request on a change to %s",
    async (change) => {
      const error = vi.spyOn(console, "error").mockImplementation(() => {});
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      const store = vi.mocked(resolveOAuthAccessToken).mockResolvedValueOnce(token);
      await startStdio();
      if (change === "lookup error")
        store.mockRejectedValueOnce(new Error("internal detail: unit-secret"));
      else
        store.mockResolvedValueOnce(
          change === "caller" ? { ...token, personId: null } : { ...token, scopes: [] },
        );
      send(1, "server/discover", { _meta: ENVELOPE });
      await vi.waitFor(() => expect(transportClosed).toHaveBeenCalledTimes(1));
      expect(sent).toEqual([]);
      expect(error).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalled();
    },
  );

  it.each(["revocation", "EOF"])("drops pending calls on %s during a lookup", async (reason) => {
    const handler = watchHandler();
    const store = vi.mocked(resolveOAuthAccessToken).mockResolvedValue(token);
    await startStdio();
    await ask(1, "server/discover", { _meta: ENVELOPE });
    let finish!: (value: ResolvedCredential | null) => void;
    store.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    send(2, "tools/call", { ...call, _meta: ENVELOPE });
    send(3, "tools/call", { ...call, _meta: ENVELOPE });
    await vi.waitFor(() => expect(store).toHaveBeenCalledTimes(3));
    if (reason === "EOF") await wire.close();
    finish(reason === "EOF" ? token : null);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(transportClosed).toHaveBeenCalledTimes(1);
    expect(store).toHaveBeenCalledTimes(3);
    expect(handler).not.toHaveBeenCalled();
    expect(sent).toHaveLength(1);
  });
});
