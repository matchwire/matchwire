import { channel } from "node:diagnostics_channel";
import { describe, expect, it } from "vitest";
import { fetchBreadcrumbScope } from "./fetch-breadcrumb-scope";

// By its literal name: the one undici publishes on, which the constant must equal.
const created = channel("undici:request:create");

/** A scope that keeps what it is given, by reference. */
function fakeScope() {
  const added: object[] = [];
  return { added, addBreadcrumb: (breadcrumb: object) => added.push(breadcrumb) };
}

/** One init's hook over a current scope the test moves. */
function wired() {
  const scopes = { caller: fakeScope(), opener: fakeScope() };
  const state: { current: () => ReturnType<typeof fakeScope> } = { current: () => scopes.caller };
  const hook = fetchBreadcrumbScope({ isolationScope: () => state.current() });
  return { scopes, state, hook };
}

const crumb = () => ({
  category: "http",
  timestamp: 1_700_000_000.5,
  data: { url: "http://peer.test/path", "http.method": "GET", status_code: 200 },
});

describe("fetchBreadcrumbScope", () => {
  it("adds the record to the scope current at creation and returns null when another scope is current at arrival", () => {
    const { scopes, state, hook } = wired();
    const request = {};
    created.publish({ request });
    state.current = () => scopes.opener;
    const breadcrumb = crumb();

    expect(hook(breadcrumb, { request })).toBeNull();

    expect(scopes.caller.added).toHaveLength(1);
    expect(scopes.caller.added[0]).toBe(breadcrumb);
    expect(breadcrumb).toEqual(crumb());
    expect(scopes.opener.added).toEqual([]);
  });

  it("returns the record itself and adds nothing when the same scope is still current", () => {
    const { scopes, hook } = wired();
    const request = {};
    created.publish({ request });
    const breadcrumb = crumb();

    expect(hook(breadcrumb, { request })).toBe(breadcrumb);

    expect(scopes.caller.added).toEqual([]);
  });

  it.each([
    ["no hint", undefined],
    ["a hint without a request", {}],
    ["a request that is no object", { request: "GET /" }],
    ["a null request", { request: null }],
    ["a request it never saw created", { request: {} }],
  ])("returns the record itself and adds nothing given %s", (_name, hint) => {
    const { scopes, state, hook } = wired();
    created.publish({ request: {} });
    let asked = 0;
    state.current = () => {
      asked += 1;
      return scopes.opener;
    };
    const breadcrumb = crumb();

    expect(hook(breadcrumb, hint)).toBe(breadcrumb);

    expect(scopes.caller.added).toEqual([]);
    expect(scopes.opener.added).toEqual([]);
    // A record of no remembered call — every log line — costs no scope lookup.
    expect(asked).toBe(0);
  });

  it("remembers nothing from a message that carries no request object", () => {
    const { scopes, state, hook } = wired();
    expect(() => created.publish({})).not.toThrow();
    expect(() => created.publish({ request: "GET /" })).not.toThrow();
    state.current = () => scopes.opener;
    const breadcrumb = crumb();

    expect(hook(breadcrumb, { request: "GET /" })).toBe(breadcrumb);
    expect(scopes.caller.added).toEqual([]);
  });

  it("moves each init's record to that init's own scope", () => {
    const first = wired();
    const second = wired();
    const request = {};
    created.publish({ request });
    first.state.current = () => first.scopes.opener;
    second.state.current = () => second.scopes.opener;

    const forFirst = crumb();
    const forSecond = crumb();

    expect(first.hook(forFirst, { request })).toBeNull();
    expect(second.hook(forSecond, { request })).toBeNull();

    expect(first.scopes.caller.added).toEqual([forFirst]);
    expect(first.scopes.caller.added[0]).toBe(forFirst);
    expect(second.scopes.caller.added[0]).toBe(forSecond);
    expect(second.scopes.caller.added).toHaveLength(1);
  });

  it("lets nothing out of the subscriber when the scope accessor throws, and returns the record", () => {
    const { state, hook } = wired();
    state.current = () => {
      throw new Error("no scope");
    };
    const request = {};
    expect(() => created.publish({ request })).not.toThrow();
    const breadcrumb = crumb();

    expect(hook(breadcrumb, { request })).toBe(breadcrumb);
  });

  it("returns the record when the accessor throws at arrival", () => {
    const { scopes, state, hook } = wired();
    const request = {};
    created.publish({ request });
    state.current = () => {
      throw new Error("no scope");
    };
    const breadcrumb = crumb();

    expect(hook(breadcrumb, { request })).toBe(breadcrumb);
    expect(scopes.caller.added).toEqual([]);
  });

  it("returns the record when the remembered scope's addBreadcrumb throws", () => {
    const { scopes, state, hook } = wired();
    scopes.caller.addBreadcrumb = () => {
      throw new Error("scope refused");
    };
    const request = {};
    created.publish({ request });
    state.current = () => scopes.opener;
    const breadcrumb = crumb();

    expect(hook(breadcrumb, { request })).toBe(breadcrumb);
    expect(scopes.opener.added).toEqual([]);
  });
});
