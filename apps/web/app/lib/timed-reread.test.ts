import { redirect } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { thrownRouteError } from "../components/shell/route-error-test-fixture";
import {
  beginTimedReread,
  endTimedReread,
  keepThroughTimedReread,
  type TimedRereadRouter,
} from "./timed-reread";

/**
 * The seat a route's `clientLoader` runs its read through. What the server
 * settled is never touched; a read that reached no answer is answered with
 * the router's own data for the route only while the clock's pass is marked
 * and running over the very page the request reads, and thrown on — the very
 * failure, unwrapped — everywhere else.
 */

const PAGE = "/org/decisions?tab=matched";
const SHELL = "layouts/staff-shell";
const HOME = "routes/org-home";

function at(pathAndQuery: string): { pathname: string; search: string } {
  const [pathname = "", query] = pathAndQuery.split("?");
  return { pathname, search: query === undefined ? "" : `?${query}` };
}

type State = TimedRereadRouter["state"];
/** A router mid-pass over `PAGE`, the shell and the home on it — each field overridable. */
function router(overrides: Partial<State> = {}): { state: State } {
  return {
    state: {
      location: at(PAGE),
      navigation: { state: "idle" },
      revalidation: "loading",
      matches: [{ route: { id: SHELL } }, { route: { id: HOME } }],
      loaderData: { [SHELL]: { badge: 3 }, [HOME]: { rows: ["held"] } },
      ...overrides,
    },
  };
}

const request = (pathAndQuery = PAGE, signal?: AbortSignal) =>
  new Request(`http://app.test${pathAndQuery}`, { signal });
const cut = () => new TypeError("Failed to fetch");
const failing = (error: unknown) => async () => {
  throw error;
};
const keep = (serverLoader: () => Promise<unknown>, asked = request(), ids = [HOME]) =>
  keepThroughTimedReread(ids, asked, serverLoader);

afterEach(() => {
  endTimedReread();
});

describe("timed refresh recovery", () => {
  it("AC12: preserves successful responses instead of substituting router data", async () => {
    beginTimedReread(router());
    const settled = { rows: ["fresh"] };
    expect(await keep(async () => settled)).toBe(settled);
  });

  it("AC12: returns the identical route data reference on flagged same-page refresh failure", async () => {
    const live = router();
    beginTimedReread(live);
    expect(await keep(failing(cut()))).toBe(live.state.loaderData[HOME]);
    // A 5xx and an undecodable body are the same read that reached no answer.
    const down = await thrownRouteError(null, { status: 503 });
    expect(await keep(failing(down))).toBe(live.state.loaderData[HOME]);
    expect(await keep(failing(new SyntaxError("Unexpected token")))).toBe(
      live.state.loaderData[HOME],
    );
    // Each route answers with its own entry.
    expect(await keep(failing(cut()), request(), [SHELL])).toBe(live.state.loaderData[SHELL]);
  });

  it("AC9: uses router data at failure time rather than initial or rendered data", async () => {
    const live = router();
    beginTimedReread(live);
    // A write's own re-read lands in the router while the clock's read is still out.
    const afterTheAnswer = { rows: ["after the answer"] };
    live.state = {
      ...live.state,
      loaderData: { ...live.state.loaderData, [HOME]: afterTheAnswer },
    };
    expect(await keep(failing(cut()))).toBe(afterTheAnswer);
  });

  it("AC12: propagates 401, 403, 404 and redirects even when flagged", async () => {
    beginTimedReread(router());
    for (const status of [401, 403, 404]) {
      const verdict = await thrownRouteError(null, { status });
      await expect(keep(failing(verdict))).rejects.toBe(verdict);
    }
    const away = redirect("/signin");
    await expect(keep(failing(away))).rejects.toBe(away);
  });

  it("AC12: rethrows the original unmarked failure", async () => {
    const failure = cut();
    await expect(keep(failing(failure))).rejects.toBe(failure);
    const down = await thrownRouteError(null, { status: 503 });
    await expect(keep(failing(down))).rejects.toBe(down);
    // Raised and lowered again: the pass is over.
    endTimedReread(beginTimedReread(router()));
    await expect(keep(failing(failure))).rejects.toBe(failure);
  });

  it("preserves the newer marker when a superseded refresh finishes", async () => {
    const live = router();
    const replaced = beginTimedReread(live);
    const replacement = beginTimedReread(live);
    endTimedReread(replaced);
    expect(await keep(failing(cut()))).toBe(live.state.loaderData[HOME]);
    endTimedReread(replacement);
    const failure = cut();
    await expect(keep(failing(failure))).rejects.toBe(failure);
  });

  it("AC10: throws during navigation even to the same URL", async () => {
    const failure = cut();
    for (const moving of ["loading", "submitting"]) {
      beginTimedReread(router({ navigation: { state: moving } }));
      await expect(keep(failing(failure))).rejects.toBe(failure);
    }
  });

  it("AC11: throws outside active revalidation despite stale markers after actions", async () => {
    beginTimedReread(router({ revalidation: "idle" }));
    const failure = cut();
    await expect(keep(failing(failure))).rejects.toBe(failure);
  });

  it("AC10: throws for a different page or tab", async () => {
    beginTimedReread(router());
    const failure = cut();
    for (const other of ["/org", "/org/decisions", "/org/decisions?tab=reply"]) {
      await expect(keep(failing(failure), request(other))).rejects.toBe(failure);
    }
  });

  it("AC12: throws for absent routes and missing data", async () => {
    const failure = cut();
    beginTimedReread(router({ matches: [{ route: { id: SHELL } }] }));
    await expect(keep(failing(failure))).rejects.toBe(failure);
    beginTimedReread(router({ loaderData: { [SHELL]: { badge: 3 } } }));
    await expect(keep(failing(failure))).rejects.toBe(failure);
    // An id from another module's vocabulary is no entry either.
    beginTimedReread(router());
    await expect(keep(failing(failure), request(), ["routes/job-room"])).rejects.toBe(failure);
  });

  it("selects the current route's data when two routes share a module", async () => {
    const queue = { rows: ["staff queue"] };
    const live = router({
      matches: [{ route: { id: "routes/org-decisions" } }],
      loaderData: { "routes/org-decisions": queue },
    });
    beginTimedReread(live);
    expect(
      await keep(failing(cut()), request(), ["routes/decisions", "routes/org-decisions"]),
    ).toBe(queue);
  });

  it("AC12: throws for aborted reads discarded by the router", async () => {
    beginTimedReread(router());
    const dropped = new AbortController();
    dropped.abort();
    const failure = new DOMException("The operation was aborted.", "AbortError");
    await expect(keep(failing(failure), request(PAGE, dropped.signal))).rejects.toBe(failure);
  });

  it("matches encoded request queries to raw router queries", async () => {
    const live = router({ location: at("/jobs/1?q=Montréal") });
    beginTimedReread(live);
    expect(await keep(failing(cut()), request("/jobs/1?q=Montr%C3%A9al"))).toBe(
      live.state.loaderData[HOME],
    );
  });
});
