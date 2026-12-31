import { data, redirect } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { thrownRouteError } from "../components/shell/route-error-test-fixture";
import { beginTimedReread, endTimedReread, type TimedRereadRouter } from "./timed-reread";
import {
  clearLastSend,
  guardPostedRead,
  guardRead,
  guardTransport,
  isReadFailed,
  isSendTooLarge,
  isTimedReadFailed,
  isTransportFailed,
  readLastSend,
  sendFailedText,
  TRANSPORT_FAILED_STATUS,
} from "./transport-failure";

/** The answer's shape as the router unwraps it, and the status it rides on. */
function unwrap(answer: unknown): { data: unknown; status: number | undefined } {
  const typed = answer as { data: unknown; init: { status?: number } | null };
  return { data: typed.data, status: typed.init?.status };
}

describe("guardTransport", () => {
  it("preserves resolved serverAction success and error values", async () => {
    expect(await guardTransport(async () => ({ ok: true as const, intent: "reply" }))).toEqual({
      ok: true,
      intent: "reply",
    });
    const refused = data({ error: "The body is too long." }, { status: 400 });
    expect(await guardTransport(async () => refused)).toBe(refused);
  });

  it("returns 503 with transportFailed on fetch TypeError to avoid default revalidation", async () => {
    const answer = unwrap(
      await guardTransport(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    expect(answer.data).toEqual({ transportFailed: true });
    expect(answer.status).toBe(TRANSPORT_FAILED_STATUS);
    expect(answer.status).toBeGreaterThanOrEqual(500);
    expect(isTransportFailed(answer.data)).toBe(true);
  });

  it("handles undecodable responses and 5xx route responses as transport failures", async () => {
    expect(
      unwrap(
        await guardTransport(async () => {
          throw new Error("Unable to decode turbo-stream response");
        }),
      ).data,
    ).toEqual({ transportFailed: true });
    const serverDown = await thrownRouteError("Bad Gateway", { status: 502 });
    expect(
      unwrap(
        await guardTransport(async () => {
          throw serverDown;
        }),
      ).data,
    ).toEqual({ transportFailed: true });
  });

  it("returns a fresh failure object to distinguish retries", async () => {
    const fail = async () => {
      throw new TypeError("Failed to fetch");
    };
    expect(unwrap(await guardTransport(fail)).data).not.toBe(
      unwrap(await guardTransport(fail)).data,
    );
  });

  it("rethrows redirect responses unchanged to the router", async () => {
    const away = redirect("/org/signin");
    await expect(
      guardTransport(async () => {
        throw away;
      }),
    ).rejects.toBe(away);
  });

  it("rethrows 4xx route responses to the boundary except 413", async () => {
    for (const status of [400, 403, 404, 422]) {
      const verdict = await thrownRouteError("Access denied.", { status });
      await expect(
        guardTransport(async () => {
          throw verdict;
        }),
        String(status),
      ).rejects.toBe(verdict);
    }
  });

  it("returns 503 with transportFailed and tooLarge for 413 and records the response", async () => {
    // The gate answers 413 with no body; a proxy's 413 reads the same.
    const refused = await thrownRouteError(null, { status: 413 });
    const fail = async () => {
      throw refused;
    };
    const answer = unwrap(await guardTransport(fail));
    expect(answer.data).toEqual({ transportFailed: true, tooLarge: true });
    expect(answer.status).toBe(TRANSPORT_FAILED_STATUS);
    expect(isTransportFailed(answer.data)).toBe(true);
    expect(isSendTooLarge(answer.data)).toBe(true);
    expect(readLastSend()?.failed).toBe(answer.data);
    // A second refusal is a new answer to the fetcher's readers.
    expect(unwrap(await guardTransport(fail)).data).not.toBe(answer.data);
    clearLastSend();
  });

  it("omits tooLarge for TypeError, 5xx and decoding failures", async () => {
    const serverDown = await thrownRouteError("Bad Gateway", { status: 502 });
    for (const thrown of [
      new TypeError("Failed to fetch"),
      new Error("Unable to decode turbo-stream response"),
      serverDown,
    ]) {
      const answer = unwrap(
        await guardTransport(async () => {
          throw thrown;
        }),
      );
      expect(answer.data).toEqual({ transportFailed: true });
      expect(isSendTooLarge(answer.data)).toBe(false);
    }
    clearLastSend();
  });

  it("selects oversized or network failure copy via sendFailedText", () => {
    const t = ((key: string) => key) as unknown as Parameters<typeof sendFailedText>[0];
    expect(sendFailedText(t, { transportFailed: true, tooLarge: true })).toBe(
      "common:error.sendTooLarge",
    );
    expect(sendFailedText(t, { transportFailed: true })).toBe("common:error.sendFailed");
    expect(sendFailedText(t, undefined)).toBe("common:error.sendFailed");
    // The mark alone, without the answer's shape, is not an answer.
    expect(sendFailedText(t, { tooLarge: true })).toBe("common:error.sendFailed");
  });

  it("checks only the shape in isTransportFailed", () => {
    expect(isTransportFailed({ transportFailed: true })).toBe(true);
    expect(isTransportFailed({ transportFailed: false })).toBe(false);
    expect(isTransportFailed({ error: "x" })).toBe(false);
    expect(isTransportFailed(undefined)).toBe(false);
    expect(isTransportFailed(null)).toBe(false);
  });
});

/** The router as a guard reads it: whether a pass is running, and whether a move is under way. */
function routerIn(revalidation: string, navigation: string): TimedRereadRouter {
  return {
    state: {
      location: { pathname: "/org/decisions", search: "" },
      navigation: { state: navigation },
      revalidation,
      matches: [],
      loaderData: {},
    },
  };
}

describe("guardRead failures during timer-triggered revalidation", () => {
  afterEach(() => endTimedReread());
  const cut = async () => {
    throw new TypeError("Failed to fetch");
  };

  it("returns a fresh readFailed and timed result on every flagged refresh failure outside navigation", async () => {
    beginTimedReread(routerIn("loading", "idle"));
    const serverDown = await thrownRouteError("Bad Gateway", { status: 502 });
    for (const thrown of [new TypeError("Failed to fetch"), serverDown]) {
      const answer = await guardRead(async () => {
        throw thrown;
      });
      expect(answer).toEqual({ readFailed: true, timed: true });
      expect(isReadFailed(answer)).toBe(true);
      expect(isTimedReadFailed(answer)).toBe(true);
    }
    expect(await guardRead(cut)).not.toBe(await guardRead(cut));
  });

  it.each([
    ["no timer marker", null, "loading", "idle"],
    ["revalidation finished", "marked", "idle", "idle"],
    ["navigation started", "marked", "loading", "loading"],
    ["submission navigation started", "marked", "loading", "submitting"],
  ])("%s: returns readFailed without a marker", async (_name, marked, revalidation, navigation) => {
    if (marked !== null) beginTimedReread(routerIn(revalidation, navigation));
    const answer = await guardRead(cut);
    expect(answer).toEqual({ readFailed: true });
    expect(isTimedReadFailed(answer)).toBe(false);
  });

  it("uses router state at failure time and leaves failures unmarked once cleared", async () => {
    const state = {
      location: { pathname: "/org/decisions", search: "" },
      navigation: { state: "idle" },
      revalidation: "loading",
      matches: [],
      loaderData: {},
    };
    const pass = beginTimedReread({ state });
    let fail: (() => void) | null = null;
    const pending = guardRead(
      () =>
        new Promise<never>((_resolve, reject) => {
          fail = () => reject(new TypeError("Failed to fetch"));
        }),
    );
    state.revalidation = "idle";
    (fail as (() => void) | null)?.();
    expect(await pending).toEqual({ readFailed: true });
    state.revalidation = "loading";
    endTimedReread(pass);
    expect(await guardRead(cut)).toEqual({ readFailed: true });
  });

  it("passes successes, redirects and 4xx through even while flagged", async () => {
    beginTimedReread(routerIn("loading", "idle"));
    const hits = { hits: [] };
    expect(await guardRead(async () => hits)).toBe(hits);
    const away = redirect("/signin");
    await expect(
      guardRead(async () => {
        throw away;
      }),
    ).rejects.toBe(away);
    const verdict = await thrownRouteError({ error: "unauthorized" }, { status: 401 });
    await expect(
      guardRead(async () => {
        throw verdict;
      }),
    ).rejects.toBe(verdict);
  });

  it("ignores the timer marker for POST-based reads", async () => {
    beginTimedReread(routerIn("loading", "idle"));
    const answer = await guardPostedRead(cut);
    expect(unwrap(answer).data).toEqual({ readFailed: true });
  });
});

describe("guardRead", () => {
  it("returns resolved serverLoader values unchanged", async () => {
    const hits = { hits: [{ display: "matchwire" }] };
    expect(await guardRead(async () => hits)).toBe(hits);
  });

  it("returns readFailed for fetch TypeError, 5xx and unreadable bodies", async () => {
    const serverDown = await thrownRouteError("Bad Gateway", { status: 502 });
    for (const thrown of [
      new TypeError("Failed to fetch"),
      serverDown,
      new Error("Unable to decode turbo-stream response"),
    ]) {
      const answer = await guardRead(async () => {
        throw thrown;
      });
      expect(answer).toEqual({ readFailed: true });
      expect(isReadFailed(answer)).toBe(true);
    }
  });

  it("returns a fresh failure object so repeated failures reach the component", async () => {
    const fail = async () => {
      throw new TypeError("Failed to fetch");
    };
    expect(await guardRead(fail)).not.toBe(await guardRead(fail));
  });

  it("rethrows redirects and 4xx including 401 to the boundary", async () => {
    const away = redirect("/signin");
    await expect(
      guardRead(async () => {
        throw away;
      }),
    ).rejects.toBe(away);
    for (const status of [400, 401, 403, 404, 413]) {
      const verdict = await thrownRouteError({ error: "unauthorized" }, { status });
      await expect(
        guardRead(async () => {
          throw verdict;
        }),
        String(status),
      ).rejects.toBe(verdict);
    }
  });

  it("neither creates nor clears the last failed submission on reads", async () => {
    await guardRead(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(readLastSend()).toBeNull();
    await guardTransport(async () => {
      throw new TypeError("Failed to fetch");
    });
    const cutOff = readLastSend();
    expect(cutOff).not.toBeNull();
    await guardRead(async () => ({ hits: [] }));
    await guardRead(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(readLastSend()).toBe(cutOff);
    clearLastSend();
  });

  it("checks only the read failure shape and distinguishes submission results", () => {
    expect(isReadFailed({ readFailed: true })).toBe(true);
    expect(isReadFailed({ readFailed: false })).toBe(false);
    expect(isReadFailed({ transportFailed: true })).toBe(false);
    expect(isReadFailed({ hits: [] })).toBe(false);
    expect(isReadFailed(undefined)).toBe(false);
    expect(isReadFailed(null)).toBe(false);
    expect(isTransportFailed({ readFailed: true })).toBe(false);
  });
});

describe("guardPostedRead for POST-based reads", () => {
  it("returns resolved serverAction values without wrapping", async () => {
    const counted = { total: 3, byCurrency: [], newLast7Days: 0 };
    expect(await guardPostedRead(async () => counted)).toBe(counted);
  });

  it("returns 503 readFailed for TypeError, 5xx and unreadable bodies without revalidating loaders", async () => {
    const serverDown = await thrownRouteError("Bad Gateway", { status: 502 });
    for (const thrown of [
      new TypeError("Failed to fetch"),
      serverDown,
      new Error("Unable to decode turbo-stream response"),
    ]) {
      const answer = unwrap(
        await guardPostedRead(async () => {
          throw thrown;
        }),
      );
      expect(answer.data).toEqual({ readFailed: true });
      expect(isReadFailed(answer.data)).toBe(true);
      // Not the send's shape: no face reads it as a cut-off send.
      expect(isTransportFailed(answer.data)).toBe(false);
      expect(answer.status).toBe(TRANSPORT_FAILED_STATUS);
      expect(answer.status).toBeGreaterThanOrEqual(500);
    }
  });

  it("returns a new object for each failure", async () => {
    const fail = async () => {
      throw new TypeError("Failed to fetch");
    };
    expect(unwrap(await guardPostedRead(fail)).data).not.toBe(
      unwrap(await guardPostedRead(fail)).data,
    );
  });

  it("rethrows redirects and 4xx including 401 and 413 to the boundary", async () => {
    const away = redirect("/signin");
    await expect(
      guardPostedRead(async () => {
        throw away;
      }),
    ).rejects.toBe(away);
    for (const status of [400, 401, 403, 404, 413]) {
      const verdict = await thrownRouteError({ error: "unauthorized" }, { status });
      await expect(
        guardPostedRead(async () => {
          throw verdict;
        }),
        String(status),
      ).rejects.toBe(verdict);
    }
  });

  it("preserves failed submission history on failure, success and rethrow", async () => {
    await guardPostedRead(async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(readLastSend()).toBeNull();
    await guardTransport(async () => {
      throw new TypeError("Failed to fetch");
    });
    const cutOff = readLastSend();
    expect(cutOff).not.toBeNull();
    await guardPostedRead(async () => ({ total: 0, byCurrency: [], newLast7Days: 0 }));
    await guardPostedRead(async () => {
      throw new TypeError("Failed to fetch");
    });
    const verdict = await thrownRouteError({ error: "invalid_frame" }, { status: 400 });
    await expect(
      guardPostedRead(async () => {
        throw verdict;
      }),
    ).rejects.toBe(verdict);
    expect(readLastSend()).toBe(cutOff);
    clearLastSend();
  });
});
