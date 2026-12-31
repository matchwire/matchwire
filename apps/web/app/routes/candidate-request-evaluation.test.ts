import { describe, expect, it } from "vitest";
import type { Route } from "./+types/candidate-request-evaluation";
import { action, loader } from "./candidate-request-evaluation";

/**
 * The retired single-request compose is a silent permanent redirect into the
 * candidate room — GET and POST alike, always to the BARE room (the old face
 * had no query worth carrying, so any query is dropped). No copy anywhere (D4).
 */

const PERSON_ID = "00000000-0000-4000-8000-0000000000bb";

function args(url: string) {
  return {
    request: new Request(url, { method: "GET" }),
    params: { personId: PERSON_ID },
    context: {},
  } as unknown as Route.LoaderArgs;
}

describe("/candidates/:personId/request-evaluation → 301", () => {
  it("GET: 301 to the bare room", () => {
    const response = loader(args(`http://localhost/candidates/${PERSON_ID}/request-evaluation`));
    expect(response.status).toBe(301);
    expect(response.headers.get("Location")).toBe(`/candidates/${PERSON_ID}`);
  });

  it("GET with a query: the query is dropped — the Location stays bare", () => {
    const response = loader(
      args(`http://localhost/candidates/${PERSON_ID}/request-evaluation?job=j-1&x=y`),
    );
    expect(response.status).toBe(301);
    expect(response.headers.get("Location")).toBe(`/candidates/${PERSON_ID}`);
  });

  it("POST: the action mirrors the same bare 301", () => {
    const response = action(
      args(
        `http://localhost/candidates/${PERSON_ID}/request-evaluation?job=j-2`,
      ) as unknown as Route.ActionArgs,
    );
    expect(response.status).toBe(301);
    expect(response.headers.get("Location")).toBe(`/candidates/${PERSON_ID}`);
  });
});
