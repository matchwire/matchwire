/** One call of the fake's `handler`: the request, and the caller the host resolved for it. */
export interface OneHttpRouteCall {
  readonly req: unknown;
  readonly caller: unknown;
}

/**
 * The fake's shape, spelled without Express's types — this package does not
 * depend on Express. The response is the two methods the handler uses. The
 * backend checks from its side that `handler` still is one of its route
 * handlers: its typecheck assigns it to the handler type, and its tests put
 * the fake through a real app.
 */
export interface OneHttpRoute {
  readonly method: "post";
  readonly path: "/test-ee-route";
  readonly access: { readonly kind: "public" };
  readonly handler: (
    req: unknown,
    res: { status(code: number): { json(body: unknown): unknown } },
    caller: unknown,
  ) => void;
  readonly calls: readonly OneHttpRouteCall[];
}

/**
 * One HTTP route to put in a bundle: `[oneHttpRoute()]`. It is always
 * `POST /test-ee-route`, open to anyone. `handler` records `{ req, caller }`
 * in `calls`, in call order, and answers `200 { "ok": true }`. Each call of
 * this function returns a new plain object with its own `calls`, so a test
 * varies one declaration with a spread — `{ ...oneHttpRoute(), method: "get" }`
 * keeps recording into the `calls` of the object it was spread from.
 */
export function oneHttpRoute(): OneHttpRoute {
  const calls: OneHttpRouteCall[] = [];
  return {
    method: "post",
    path: "/test-ee-route",
    access: { kind: "public" },
    handler: (req, res, caller) => {
      calls.push({ req, caller });
      res.status(200).json({ ok: true });
    },
    calls,
  };
}
