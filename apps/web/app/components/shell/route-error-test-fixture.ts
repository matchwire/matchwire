import { createMemoryRouter, data } from "react-router";

/**
 * Produces a real route-error response by making a loader call
 * `throw data(body, init)` through a real router. This follows the production
 * path instead of constructing the internal `UNSAFE_ErrorResponseImpl`. Kept
 * as a test-only support module alongside `jaTestInstance`.
 */
export async function thrownRouteError(body: unknown, init: { status: number }): Promise<unknown> {
  const router = createMemoryRouter(
    [
      {
        id: "thrower",
        path: "/",
        loader: () => {
          throw data(body, init);
        },
        Component: () => null,
      },
    ],
    { initialEntries: ["/"] },
  );
  try {
    await new Promise<void>((resolve) => {
      if (router.state.initialized) {
        resolve();
        return;
      }
      const unsubscribe = router.subscribe((state) => {
        if (state.initialized) {
          unsubscribe();
          resolve();
        }
      });
    });
    const error = router.state.errors?.thrower;
    if (error === undefined) {
      throw new Error("expected the loader throw to land in router.state.errors");
    }
    return error;
  } finally {
    router.dispose();
  }
}
