import { afterEach, describe, expect, it, vi } from "vitest";
import { shouldRevalidateIgnoringSettings } from "../lib/settings-revalidate";
import { beginTimedReread, endTimedReread, type TimedRereadRouter } from "../lib/timed-reread";
import { shouldRevalidate } from "./candidate-shell";

vi.mock("@sentry/react-router", () => ({ captureException: vi.fn() }));

/**
 * The candidate shell's answer to "does this pass read you": a page's own
 * re-read on a clock does not (nothing the shell shows moves with it), and
 * every other consult is answered exactly as the shared settings predicate
 * answers it.
 */

type Consult = Parameters<typeof shouldRevalidate>[0];

function consult(
  from: string,
  to: string,
  extra: { formMethod?: "POST"; defaultShouldRevalidate?: boolean } = {},
): Consult {
  return {
    currentUrl: new URL(`http://app.test${from}`),
    nextUrl: new URL(`http://app.test${to}`),
    currentParams: {},
    nextParams: {},
    defaultShouldRevalidate: extra.defaultShouldRevalidate ?? true,
    ...(extra.formMethod !== undefined && { formMethod: extra.formMethod }),
  } as Consult;
}

const router: TimedRereadRouter = {
  state: {
    location: { pathname: "/profile", search: "" },
    navigation: { state: "idle" },
    revalidation: "loading",
    matches: [],
    loaderData: {},
  },
};

/** Every shape of consult the shell is asked: the page's own pass, a send's re-read, moves, the overlay. */
const CONSULTS: readonly { name: string; args: () => Consult }[] = [
  { name: "the page's own pass", args: () => consult("/profile", "/profile") },
  {
    name: "the page's own pass, the router's default being no",
    args: () => consult("/profile", "/profile", { defaultShouldRevalidate: false }),
  },
  {
    name: "the page's own pass over a query",
    args: () => consult("/profile?focus=summary", "/profile?focus=summary"),
  },
  {
    name: "the re-read behind a send",
    args: () => consult("/profile", "/profile", { formMethod: "POST" }),
  },
  {
    name: "the re-read behind a send, the router's default being no",
    args: () =>
      consult("/profile", "/profile", { formMethod: "POST", defaultShouldRevalidate: false }),
  },
  { name: "a move to another page", args: () => consult("/profile", "/conditions") },
  {
    name: "a move that changes a query",
    args: () => consult("/profile", "/profile?focus=summary"),
  },
  {
    name: "the settings overlay opening",
    args: () => consult("/profile", "/profile?settings=account"),
  },
  {
    name: "the settings overlay switching tabs",
    args: () => consult("/profile?settings=account", "/profile?settings=display"),
  },
  {
    name: "the settings overlay closing",
    args: () => consult("/profile?settings=account", "/profile"),
  },
];

afterEach(() => {
  endTimedReread();
});

describe("skips candidate slots on timed revalidation", () => {
  it("AC7: matches the shared rule for all requests without the flag", () => {
    for (const { name, args } of CONSULTS) {
      expect(shouldRevalidate(args()), name).toBe(shouldRevalidateIgnoringSettings(args()));
    }
  });

  it("AC7: skips only same-URL revalidation without submission while flagged", () => {
    beginTimedReread(router);
    const changed: string[] = [];
    for (const { name, args } of CONSULTS) {
      const answer = shouldRevalidate(args());
      if (answer !== shouldRevalidateIgnoringSettings(args())) {
        changed.push(name);
        expect(answer, name).toBe(false);
      }
    }
    expect(changed).toEqual(["the page's own pass", "the page's own pass over a query"]);
  });

  it("AC7: restores normal page revalidation after clearing the flag", () => {
    const pass = beginTimedReread(router);
    expect(shouldRevalidate(consult("/profile", "/profile"))).toBe(false);
    endTimedReread(pass);
    expect(shouldRevalidate(consult("/profile", "/profile"))).toBe(true);
  });
});
