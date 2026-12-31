// @vitest-environment jsdom
import { act, useEffect, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  createRoutesStub,
  Form,
  Outlet,
  redirect,
  useActionData,
  useFetcher,
  useLocation,
  useNavigate,
  useSearchParams,
} from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import {
  afterScrimLeaves,
  LANDING_STATE_KEY,
  LandingFocus,
  landingOptions,
  readLandingMark,
  shouldLandAfterNavigation,
} from "./landing-focus";
import { NAV_PROGRESS_FOCUS_SINK_ATTR, resolveLandingTarget } from "./ui/landing-target";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

describe("shouldLandAfterNavigation (AC1)", () => {
  const from = "/org/onboarding";
  it.each([
    [
      "returns true for a POST that lands on a different pathname",
      "POST",
      "/org/ready",
      null,
      true,
    ],
    ["handles lowercase post identically", "post", "/org/ready", null, true],
    ["returns false for a POST to the same pathname", "POST", from, null, false],
    [
      "returns false for GET submissions even when the pathname changes",
      "GET",
      "/org/members",
      null,
      false,
    ],
    [
      "returns true for marked navigation without a submission",
      undefined,
      from,
      landingOptions().state,
      true,
    ],
    ["returns false without a marker or submission", undefined, "/jobs", null, false],
  ])("%s", (_name, formMethod, toPathname, toState, expected) => {
    expect(shouldLandAfterNavigation({ formMethod, fromPathname: from, toPathname, toState })).toBe(
      expected,
    );
  });

  it("accepts only true or a nonempty ID as a marker and permits unrelated markers", () => {
    expect(readLandingMark(landingOptions("tab-invites").state)).toEqual({
      marked: true,
      targetId: "tab-invites",
    });
    expect(readLandingMark({ mwInPageMove: true, [LANDING_STATE_KEY]: true })).toEqual({
      marked: true,
    });
    expect(readLandingMark({ [LANDING_STATE_KEY]: "" })).toEqual({ marked: false });
    expect(readLandingMark({ [LANDING_STATE_KEY]: false })).toEqual({ marked: false });
    expect(readLandingMark({ mwInPageMove: true })).toEqual({ marked: false });
    expect(readLandingMark(null)).toEqual({ marked: false });
  });
});

describe("resolveLandingTarget (AC2)", () => {
  function documentOf(html: string): Document {
    return new DOMParser().parseFromString(`<body>${html}</body>`, "text/html");
  }

  it("resolves the ID, [data-landing] then the first h1 or returns null", () => {
    const full = documentOf(
      '<h1 id="first">A</h1><h2 data-landing="">B</h2><a id="tab">C</a><h1>D</h1>',
    );
    expect(resolveLandingTarget(full, "tab")?.textContent).toBe("C");
    expect(resolveLandingTarget(full)?.textContent).toBe("B");
    expect(resolveLandingTarget(documentOf("<h1>E</h1><h1>F</h1>"))?.textContent).toBe("E");
    expect(resolveLandingTarget(documentOf("<p>none</p>"))).toBeNull();
  });

  it("falls back to [data-landing] and h1 when the marked ID is missing", () => {
    const doc = documentOf('<h2 data-landing="">B</h2>');
    expect(resolveLandingTarget(doc, "missing")?.textContent).toBe("B");
  });
});

describe("afterScrimLeaves", () => {
  /**
   * A beat clock turned by hand: `beat` queues a run for the next tick, so
   * the order of two waiters is read without real frames.
   */
  function beatClock() {
    let next: Array<{ run: () => void; live: boolean }> = [];
    const beat = (run: () => void) => {
      const entry = { run, live: true };
      next.push(entry);
      return () => {
        entry.live = false;
      };
    };
    const twoBeats = (run: () => void) => {
      let cancel = beat(() => {
        cancel = beat(run);
      });
      return () => cancel();
    };
    const tick = () => {
      const due = next;
      next = [];
      for (const entry of due) if (entry.live) entry.run();
    };
    return { beat, twoBeats, tick };
  }

  it("resolves on the frame after the overlay leaves, ahead of the two-frame fallback", () => {
    // The box and the third arm start while the scrim holds focus: the box
    // on the answer's commit, the arm on that commit or a beat or two later.
    // The scrim leaves before any tick from there on.
    for (const boxFirst of [true, false]) {
      for (const armStart of [0, 1, 2]) {
        for (let leaveAt = armStart; leaveAt < armStart + 8; leaveAt += 1) {
          const { beat, twoBeats, tick } = beatClock();
          const scrim = document.createElement("div");
          scrim.tabIndex = -1;
          scrim.setAttribute(NAV_PROGRESS_FOCUS_SINK_ATTR, "");
          document.body.appendChild(scrim);
          scrim.focus();
          const decided: Array<[string, number]> = [];
          let now = 0;
          const startBox = () =>
            afterScrimLeaves({ step: beat, rounds: 60, settle: beat }, () =>
              decided.push(["box", now]),
            );
          const startArm = () =>
            afterScrimLeaves({ step: twoBeats, rounds: 30, settle: twoBeats }, () =>
              decided.push(["arm", now]),
            );
          if (boxFirst) startBox();
          for (now = 0; now < 24; now += 1) {
            if (now === armStart) startArm();
            if (now === 0 && !boxFirst) startBox();
            if (now === leaveAt) scrim.remove();
            tick();
          }
          scrim.remove();
          const context = `box first ${boxFirst}, arm from ${armStart}, scrim leaves at ${leaveAt}`;
          expect(
            decided.map(([who]) => who),
            context,
          ).toEqual(["box", "arm"]);
          // The beat after the one that found the scrim gone.
          expect(decided[0]?.[1], context).toBe(leaveAt + 1);
        }
      }
    }
  });

  it("resolves immediately without an overlay", () => {
    const { beat, tick } = beatClock();
    let decided = 0;
    afterScrimLeaves({ step: beat, rounds: 60, settle: beat }, () => {
      decided += 1;
    });
    expect(decided).toBe(0);
    tick();
    expect(decided).toBe(1);
  });
});

describe("<LandingFocus /> (AC3)", () => {
  let container: HTMLElement;
  let root: Root;

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  function SubmitPage({ redirectTo }: { redirectTo: string | null }) {
    return (
      <main>
        <h1 tabIndex={-1}>Origin heading</h1>
        <Form method="post" action={redirectTo === null ? undefined : "?to=1"}>
          <button type="submit" data-testid="submit">
            Send
          </button>
        </Form>
      </main>
    );
  }

  function MovePage() {
    const navigate = useNavigate();
    return (
      <main>
        <h1 tabIndex={-1}>Origin</h1>
        <button
          type="button"
          data-testid="move"
          onClick={() =>
            void navigate("/landing?tab=invites", { ...landingOptions("tab-invites") })
          }
        >
          Move
        </button>
        <button type="button" data-testid="plain-move" onClick={() => void navigate("/landing")}>
          Unmarked
        </button>
      </main>
    );
  }

  function LandingPage({ claimFocus }: { claimFocus: boolean }) {
    // A destination that moves focus itself (a summary banner, a field): its
    // own effect runs before the layout's, so the landing finds focus taken.
    const claimed = useRef<HTMLInputElement>(null);
    useEffect(() => {
      claimed.current?.focus();
    }, []);
    return (
      <main>
        <h1 tabIndex={-1} data-testid="landing-h1">
          Destination heading
        </h1>
        <a id="tab-invites" href="/landing?tab=invites" data-testid="tab">
          Invited
        </a>
        {claimFocus ? <input ref={claimed} data-testid="claimed" /> : null}
      </main>
    );
  }

  async function mount({
    redirectTo,
    claimFocus = false,
    initialPath = "/",
  }: {
    redirectTo: string | null;
    claimFocus?: boolean;
    initialPath?: string;
  }): Promise<void> {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    // The landing lives in the root layout, as in `root.tsx`: one instance
    // outlives every route change below it.
    const Stub = createRoutesStub([
      {
        Component: () => (
          <>
            <LandingFocus />
            <Outlet />
          </>
        ),
        children: [
          {
            path: "/",
            Component: () => <SubmitPage redirectTo={redirectTo} />,
            // The action answers on a later tick, as a network action does, so
            // the submitting state renders before the answer lands.
            action: async () => {
              await new Promise((resolve) => setTimeout(resolve, 0));
              return redirectTo === null ? { ok: true } : redirect(redirectTo);
            },
          },
          {
            path: "/move",
            Component: () => <MovePage />,
          },
          {
            path: "/landing",
            loader: async () => {
              await new Promise((resolve) => setTimeout(resolve, 0));
              return null;
            },
            Component: () => <LandingPage claimFocus={claimFocus} />,
          },
        ],
      },
    ]);
    await act(async () => {
      root.render(<Stub initialEntries={[initialPath]} />);
    });
  }

  const byTestId = (testId: string): HTMLElement => {
    const element = document.querySelector<HTMLElement>(`[data-testid='${testId}']`);
    if (element === null) throw new Error(`${testId} missing`);
    return element;
  };

  async function press(testId: string): Promise<void> {
    const button = byTestId(testId);
    button.focus();
    expect(document.activeElement).toBe(button);
    await act(async () => {
      button.click();
    });
    // The action's tick, then the redirect's loader's tick: every router
    // step settles inside act, so the effects it causes run before we read.
    for (let tick = 0; tick < 3; tick += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }
  }

  it("sets document.activeElement to the destination h1 after a POST redirect", async () => {
    await mount({ redirectTo: "/landing" });
    await press("submit");
    expect(byTestId("landing-h1").textContent).toBe("Destination heading");
    expect(document.activeElement).toBe(byTestId("landing-h1"));
  });

  it("keeps focus on submit after a same-path POST", async () => {
    await mount({ redirectTo: null });
    await press("submit");
    expect(document.activeElement).toBe(byTestId("submit"));
  });

  it("defers to focus already set by the destination", async () => {
    await mount({ redirectTo: "/landing", claimFocus: true });
    await press("submit");
    expect(document.activeElement).toBe(byTestId("claimed"));
  });

  it("focuses the marked element ID on navigation", async () => {
    await mount({ redirectTo: null, initialPath: "/move" });
    await press("move");
    expect(document.activeElement).toBe(byTestId("tab"));
  });

  it("leaves focus on the body for unmarked navigation when the trigger disappears", async () => {
    await mount({ redirectTo: null, initialPath: "/move" });
    await press("plain-move");
    expect(byTestId("landing-h1")).toBeTruthy();
    expect(document.activeElement).toBe(document.body);
  });

  /**
   * The third arm: a post answered on the same pathname whose pressed element
   * left with the answer. The page below is a two-step face on one URL — the
   * first step's form is replaced by the second step when the action answers.
   */
  describe("same-path POST responses that remove the triggering element", () => {
    const keys: string[] = [];

    function StepPage({ claim }: { claim: boolean }) {
      const answer = useActionData<{ next?: boolean }>();
      const fetcher = useFetcher<{ next?: boolean }>();
      const location = useLocation();
      const [search] = useSearchParams();
      if (keys.at(-1) !== location.key) keys.push(location.key);
      // A GET lens change that also swaps the form out: the hand leaves, and
      // only the method keeps the arm from landing.
      const next =
        answer?.next === true || fetcher.data?.next === true || search.get("next") === "1";
      const claimed = useRef<HTMLInputElement>(null);
      useEffect(() => {
        if (next) claimed.current?.focus();
      }, [next]);
      return (
        <main>
          <h1 tabIndex={-1} data-testid="step-h1">
            Step heading
          </h1>
          {next ? (
            <>
              <p data-testid="second">Next step</p>
              {claim ? <input ref={claimed} data-testid="claimed" /> : null}
            </>
          ) : (
            <>
              {/* Leaves with the answer, so only the arm's own guard keeps a
                  send that started on it from landing. */}
              <div tabIndex={-1} {...{ [NAV_PROGRESS_FOCUS_SINK_ATTR]: "" }} data-testid="sink" />
              <Form method="post">
                <input name="code" data-testid="field" />
                <button type="submit" name="intent" value="next" data-testid="go">
                  Continue
                </button>
                <button type="submit" name="intent" value="refuse" data-testid="refused">
                  Rejected
                </button>
              </Form>
              <Form method="get">
                <button type="submit" name="next" value="1" data-testid="get">
                  Filter
                </button>
              </Form>
              <fetcher.Form method="post">
                <button type="submit" name="intent" value="next" data-testid="fetch">
                  Send here
                </button>
              </fetcher.Form>
            </>
          )}
        </main>
      );
    }

    async function mountStep(claim = false): Promise<void> {
      keys.length = 0;
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      const Stub = createRoutesStub([
        {
          Component: () => (
            <>
              <LandingFocus />
              <Outlet />
            </>
          ),
          children: [
            {
              path: "/step",
              Component: () => <StepPage claim={claim} />,
              // A loader to run, so a GET submission passes through a pending
              // state the arm can see.
              loader: async ({ request }) => {
                if (new URL(request.url).searchParams.has("next")) {
                  await new Promise((resolve) => setTimeout(resolve, 0));
                }
                return null;
              },
              shouldRevalidate: ({ currentUrl, nextUrl }) => currentUrl.search !== nextUrl.search,
              action: async ({ request }) => {
                const intent = (await request.formData()).get("intent");
                await new Promise((resolve) => setTimeout(resolve, 0));
                return { next: intent === "next" };
              },
            },
          ],
        },
      ]);
      await act(async () => {
        root.render(<Stub initialEntries={["/step"]} />);
      });
    }

    /** Both beats the arm waits: two frames, each followed by a task. */
    async function twoBeats(): Promise<void> {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 80));
      });
    }

    it("focuses the heading after two frames if the trigger disappears without a focus owner", async () => {
      await mountStep();
      await press("go");
      expect(byTestId("second")).toBeTruthy();
      // Not in the answer's own task: the nearer rules get their beat first.
      expect(document.activeElement).toBe(document.body);
      await twoBeats();
      expect(document.activeElement).toBe(byTestId("step-h1"));
    });

    it("changes the history key on a same-URL POST response", async () => {
      await mountStep();
      expect(keys).toHaveLength(1);
      await press("refused");
      expect(keys).toHaveLength(2);
      expect(keys[1]).not.toBe(keys[0]);
    });

    it("handles Enter submission from a field removed by the response", async () => {
      await mountStep();
      const field = byTestId("field");
      field.focus();
      await act(async () => {
        field.closest("form")?.requestSubmit(byTestId("go"));
      });
      for (let tick = 0; tick < 3; tick += 1) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      }
      await twoBeats();
      expect(document.activeElement).toBe(byTestId("step-h1"));
    });

    it("keeps focus when refusal leaves the trigger in place", async () => {
      await mountStep();
      await press("refused");
      await twoBeats();
      expect(document.activeElement).toBe(byTestId("refused"));
    });

    it("preserves focus assigned by the new view", async () => {
      await mountStep(true);
      await press("go");
      await twoBeats();
      expect(document.activeElement).toBe(byTestId("claimed"));
    });

    it("preserves focus set by the user during the two frames", async () => {
      await mountStep();
      await press("go");
      const elsewhere = document.createElement("button");
      container.appendChild(elsewhere);
      elsewhere.focus();
      await twoBeats();
      expect(document.activeElement).toBe(elsewhere);
    });

    /** A scrim still fading out after idle: it holds focus until it leaves. */
    function fadingScrim(): HTMLElement {
      const scrim = document.createElement("div");
      scrim.tabIndex = -1;
      scrim.setAttribute(NAV_PROGRESS_FOCUS_SINK_ATTR, "");
      document.body.appendChild(scrim);
      scrim.focus();
      return scrim;
    }

    it("waits for the overlay to leave and focuses the heading if nothing receives focus", async () => {
      await mountStep();
      await press("go");
      const scrim = fadingScrim();
      await twoBeats();
      expect(document.activeElement).toBe(scrim);
      scrim.remove();
      // The round that finds the scrim gone, then the two beats a sent box
      // waiting out the same scrim is given first. Read until it
      // lands, so a loaded machine's slow frames do not decide the case.
      for (let round = 0; round < 10 && document.activeElement !== byTestId("step-h1"); round++) {
        await twoBeats();
      }
      expect(document.activeElement).toBe(byTestId("step-h1"));
    });

    it("preserves focus restored to a destination field as the overlay closes", async () => {
      await mountStep();
      await press("go");
      const scrim = fadingScrim();
      await twoBeats();
      const field = document.createElement("input");
      container.appendChild(field);
      scrim.remove();
      field.focus();
      await twoBeats();
      expect(document.activeElement).toBe(field);
    });

    it("skips focus placement when submission begins with the overlay focused and no known trigger", async () => {
      await mountStep();
      byTestId("sink").focus();
      await act(async () => {
        byTestId("field").closest("form")?.requestSubmit(byTestId("go"));
      });
      for (let tick = 0; tick < 3; tick += 1) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 0));
        });
      }
      await twoBeats();
      expect(byTestId("second")).toBeTruthy();
      expect(document.activeElement).toBe(document.body);
    });

    it("cancels pending focus placement if the root unmounts during the two frames", async () => {
      await mountStep();
      await press("go");
      act(() => root.unmount());
      const elsewhere = document.createElement("h1");
      elsewhere.tabIndex = -1;
      document.body.appendChild(elsewhere);
      try {
        await twoBeats();
        expect(document.activeElement).toBe(document.body);
      } finally {
        elsewhere.remove();
      }
      root = createRoot(container);
    });

    it("leaves focus on the body after GET removes the trigger", async () => {
      await mountStep();
      await press("get");
      expect(byTestId("second")).toBeTruthy();
      await twoBeats();
      expect(document.activeElement).toBe(document.body);
    });

    it("leaves focus on the body after a fetcher submission removes the trigger", async () => {
      await mountStep();
      await press("fetch");
      expect(byTestId("second")).toBeTruthy();
      await twoBeats();
      expect(document.activeElement).toBe(document.body);
    });
  });
});
