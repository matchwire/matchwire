import {
  createMemoryRouter,
  type DataStrategyFunction,
  type DataStrategyResult,
  type LoaderFunctionArgs,
  type MiddlewareFunction,
  redirect,
  type RouteObject,
} from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { outerRedirectRouteOf, outerRedirectWins } from "./outer-redirect";
import { beginTimedReread, endTimedReread, keepThroughTimedReread } from "./timed-reread";

/**
 * Where a move lands when an outer route and a route inside it both
 * redirect, on the real router (`createMemoryRouter`). The framework reads a
 * move in the browser as one request per route with a `clientLoader` plus
 * one for the rest, inside `runClientMiddleware`, and files each route's
 * result as its answer arrives. The `dataStrategy` here does the same, with
 * the arrival order fixed by the test, so every order can be walked.
 */

/** What one level of the table does when it is read. */
type Answer = { redirectTo: string } | { error: unknown } | { data: unknown };

interface Level {
  id: string;
  /** Whether this level runs the rule as its client middleware. */
  ruled: boolean;
  answer: Answer;
}

const DESTINATIONS = ["/outer-dest", "/middle-dest", "/inner-dest"];
const PAGE = "/app/mid/page";
const SEGMENTS = ["app", "mid", "page"];

function loaderFor(level: Level) {
  return async () => {
    const { answer } = level;
    if ("redirectTo" in answer) throw redirect(answer.redirectTo);
    if ("error" in answer) throw answer.error;
    return answer.data;
  };
}

/**
 * The levels nest from the outside in, each one a path segment of {@link PAGE}.
 * `arrival` names the order the answers are filed in; a level it leaves out
 * is filed last.
 */
function routerFor(levels: readonly Level[], arrival: readonly string[]) {
  let tree: RouteObject | undefined;
  for (let index = levels.length - 1; index >= 0; index--) {
    const level = levels[index] as Level;
    const route: RouteObject = {
      id: level.id,
      path: index === 0 ? `/${SEGMENTS[index]}` : SEGMENTS[index],
      loader: loaderFor(level),
      ...(level.ruled ? { middleware: [outerRedirectWins(level.id) as MiddlewareFunction] } : {}),
      ...(tree === undefined ? {} : { children: [tree] }),
    };
    tree = route;
  }
  if (tree === undefined) throw new Error("no levels");
  const dataStrategy: DataStrategyFunction = ({ runClientMiddleware }) =>
    runClientMiddleware(async ({ matches }) => {
      const resolved = await Promise.all(
        matches
          .filter((match) => match.shouldLoad)
          .map(async (match) => [match.route.id, await match.resolve()] as const),
      );
      const rank = (id: string) => {
        const at = arrival.indexOf(id);
        return at === -1 ? arrival.length : at;
      };
      const results: Record<string, DataStrategyResult> = {};
      for (const [id, result] of [...resolved].sort(([a], [b]) => rank(a) - rank(b))) {
        results[id] = result;
      }
      return results;
    });
  return createMemoryRouter(
    [
      { id: "start", path: "/start", loader: () => null },
      ...DESTINATIONS.map((path) => ({ id: path, path, loader: () => null })),
      tree,
    ],
    { initialEntries: ["/start"], dataStrategy },
  );
}

/** Moves from `/start` to {@link PAGE} and says where the move ended. */
async function landing(levels: readonly Level[], arrival: readonly string[]): Promise<string> {
  const router = routerFor(levels, arrival);
  await waitInitialized(router);
  await router.navigate(PAGE);
  const { pathname } = router.state.location;
  router.dispose();
  return pathname;
}

async function waitInitialized(router: ReturnType<typeof createMemoryRouter>): Promise<void> {
  if (router.state.initialized) return;
  await new Promise<void>((resolve) => {
    const stop = router.subscribe((state) => {
      if (!state.initialized) return;
      stop();
      resolve();
    });
  });
}

/** Every order a set of ids can arrive in. */
function orders(ids: readonly string[]): string[][] {
  if (ids.length <= 1) return [[...ids]];
  return ids.flatMap((id) =>
    orders(ids.filter((other) => other !== id)).map((rest) => [id, ...rest]),
  );
}

const outer = (answer: Answer, ruled = true): Level => ({ id: "outer", ruled, answer });
const middle = (answer: Answer, ruled = true): Level => ({ id: "middle", ruled, answer });
const inner = (answer: Answer): Level => ({ id: "inner", ruled: false, answer });
const to = (redirectTo: string): Answer => ({ redirectTo });
const fine: Answer = { data: { ok: true } };

describe("outer layout redirects take precedence over page redirects", () => {
  it("AC1: chooses the outer destination regardless of response order", async () => {
    for (const arrival of orders(["outer", "inner"])) {
      const levels = [outer(to("/outer-dest")), middle(fine), inner(to("/inner-dest"))];
      expect(await landing(levels, arrival), arrival.join(" → ")).toBe("/outer-dest");
    }
  });

  it("AC1: demonstrates inner precedence without the rule when the outer response arrives first", async () => {
    const landed: string[] = [];
    for (const arrival of orders(["outer", "inner"])) {
      const levels = [
        outer(to("/outer-dest"), false),
        middle(fine, false),
        inner(to("/inner-dest")),
      ];
      landed.push(await landing(levels, arrival));
    }
    expect(landed).toEqual(["/inner-dest", "/outer-dest"]);
  });

  it("AC2: selects the outermost of three redirects in all six orders", async () => {
    const all = orders(["outer", "middle", "inner"]);
    expect(all).toHaveLength(6);
    for (const arrival of all) {
      const levels = [
        outer(to("/outer-dest")),
        middle(to("/middle-dest")),
        inner(to("/inner-dest")),
      ];
      expect(await landing(levels, arrival), arrival.join(" → ")).toBe("/outer-dest");
    }
  });

  it("AC2: runs the outer rule last when the outer two levels redirect", async () => {
    for (const arrival of orders(["outer", "middle", "inner"])) {
      const levels = [outer(to("/outer-dest")), middle(to("/middle-dest")), inner(fine)];
      expect(await landing(levels, arrival), arrival.join(" → ")).toBe("/outer-dest");
      const below = [outer(fine), middle(to("/middle-dest")), inner(to("/inner-dest"))];
      expect(await landing(below, arrival), arrival.join(" → ")).toBe("/middle-dest");
    }
  });

  it("AC2: honors either redirect in isolation", async () => {
    for (const arrival of orders(["outer", "middle", "inner"])) {
      expect(await landing([outer(to("/outer-dest")), middle(fine), inner(fine)], arrival)).toBe(
        "/outer-dest",
      );
      expect(await landing([outer(fine), middle(fine), inner(to("/inner-dest"))], arrival)).toBe(
        "/inner-dest",
      );
    }
  });

  it("AC3: honors an outer redirect despite an inner error", async () => {
    for (const arrival of orders(["outer", "inner"])) {
      const levels = [outer(to("/outer-dest")), middle(fine), inner({ error: new Error("boom") })];
      expect(await landing(levels, arrival), arrival.join(" → ")).toBe("/outer-dest");
    }
  });
});

describe("preserves the results table for at most one redirect", () => {
  const data = (result: unknown): DataStrategyResult => ({ type: "data", result });
  const thrown = (result: unknown): DataStrategyResult => ({ type: "error", result });
  const rule = outerRedirectWins("outer");
  const run = (results: Record<string, DataStrategyResult>) => rule({}, async () => results);

  it("AC3: retains the same reference for no redirect, a lone redirect or errors alone", async () => {
    const tables: Record<string, DataStrategyResult>[] = [
      { inner: data({ rows: [1] }), outer: data({ badge: 3 }) },
      { inner: data({ rows: [1] }), outer: thrown(redirect("/outer-dest")) },
      { outer: data({ badge: 3 }), inner: thrown(redirect("/inner-dest")) },
      { inner: thrown(new Error("boom")), outer: thrown(new TypeError("Failed to fetch")) },
      {},
    ];
    for (const table of tables) {
      const keys = Object.keys(table);
      const answered = await run(table);
      expect(answered).toBe(table);
      expect(Object.keys(answered)).toEqual(keys);
    }
  });

  it("AC3: moves only the outer entry to the end on competing redirects without changing values", async () => {
    const outerResult = thrown(redirect("/outer-dest"));
    const innerResult = thrown(redirect("/inner-dest"));
    const sibling = data({ rows: [1] });
    const answered = await run({ outer: outerResult, sibling, inner: innerResult });
    expect(Object.keys(answered)).toEqual(["sibling", "inner", "outer"]);
    expect(answered.outer).toBe(outerResult);
    expect(answered.inner).toBe(innerResult);
    expect(answered.sibling).toBe(sibling);
  });

  it("identifies only generated middleware by its route id", () => {
    expect(outerRedirectRouteOf(rule)).toBe("outer");
    expect(outerRedirectRouteOf(() => undefined)).toBeUndefined();
    expect(outerRedirectRouteOf("outer")).toBeUndefined();
  });
});

describe("interaction with the 15-second refresh handler", () => {
  afterEach(() => {
    endTimedReread();
  });

  it("AC4: preserves the data reference when both layout and page refreshes fail", async () => {
    let cut = false;
    const shellData = { badge: 3 };
    const pageData = { rows: ["held"] };
    const server = (data: unknown) => async () => {
      if (cut) throw new TypeError("Failed to fetch");
      return data;
    };
    const keep =
      (id: string, data: unknown) =>
      ({ request }: LoaderFunctionArgs) =>
        keepThroughTimedReread([id], request, server(data));
    const dataStrategy: DataStrategyFunction = ({ runClientMiddleware }) =>
      runClientMiddleware(async ({ matches }) => {
        const results: Record<string, DataStrategyResult> = {};
        await Promise.all(
          matches
            .filter((match) => match.shouldLoad)
            .map(async (match) => {
              results[match.route.id] = await match.resolve();
            }),
        );
        return results;
      });
    const router = createMemoryRouter(
      [
        {
          id: "shell",
          path: "/org",
          loader: keep("shell", shellData),
          middleware: [outerRedirectWins("shell") as MiddlewareFunction],
          children: [{ id: "page", index: true, loader: keep("page", pageData) }],
        },
      ],
      { initialEntries: ["/org"], dataStrategy },
    );
    await waitInitialized(router);
    expect(router.state.loaderData).toEqual({ shell: shellData, page: pageData });

    cut = true;
    const pass = beginTimedReread(router);
    await router.revalidate();
    endTimedReread(pass);

    expect(router.state.errors).toBeNull();
    expect(router.state.loaderData.shell).toBe(shellData);
    expect(router.state.loaderData.page).toBe(pageData);
    expect(router.state.location.pathname).toBe("/org");
    router.dispose();
  });
});
