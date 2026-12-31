// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localeTestInstance } from "../../i18n/test-instance";
import { Banner } from "./banner";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { NOTICE_AFTER_CLOSE_MS } from "./overlay-closing";
import { pageIsLoading, SENTENCE_AFTER_CLOSE_MS, SENTENCE_WAITS_AT_MOST_MS } from "./page-settle";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** Banner provides inline action and form feedback. */
describe("Banner", () => {
  it("renders variant error with role=alert, error faces and a shape marker", () => {
    const markup = renderToStaticMarkup(
      <Banner variant="error" data-testid="signin-error">
        Incorrect email or password.
      </Banner>,
    );
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("border-error-text");
    expect(markup).toContain("bg-error-tint");
    expect(markup).toContain("text-error-text");
    // Pair semantic color with an aria-hidden shape marker.
    expect(markup).toContain('aria-hidden="true"');
    expect(markup).toContain("<svg");
    expect(markup).toContain('data-testid="signin-error"');
  });

  it("renders variant success with role=status and success faces", () => {
    const markup = renderToStaticMarkup(<Banner variant="success">Saved.</Banner>);
    expect(markup).toContain('role="status"');
    expect(markup).toContain("border-success-text");
    expect(markup).toContain("bg-success-tint");
    expect(markup).toContain('aria-hidden="true"');
  });

  it("allows an explicit role override", () => {
    const markup = renderToStaticMarkup(
      <Banner variant="error" role="status">
        Some items could not be imported.
      </Banner>,
    );
    expect(markup).toContain('role="status"');
    expect(markup).not.toContain('role="alert"');
  });

  it("merges className for spacing adjustments", () => {
    const markup = renderToStaticMarkup(
      <Banner variant="error" className="mt-3">
        Error
      </Banner>,
    );
    expect(markup).toContain("mt-3");
    expect(markup).toContain("rounded-input");
  });

  it("accepts a <ul> body (field errors)", () => {
    const markup = renderToStaticMarkup(
      <Banner variant="error">
        <ul className="m-0 list-disc pl-5">
          <li>Enter a title.</li>
          <li>Select an occupation.</li>
        </ul>
      </Banner>,
    );
    expect(markup).toContain("<ul");
    expect(markup).toContain("Enter a title.");
    expect(markup).toContain("Select an occupation.");
  });
});

/** A page whose failure lands under the open face that caused it. */
function FailingPage() {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      <button type="button" data-testid="door" onClick={() => setOpen(true)}>
        Invite
      </button>
      <Banner variant="error" data-testid="standing">
        Earlier notice
        <button type="button" data-testid="standing-hand">
          Details
        </button>
      </Banner>
      {failed ? (
        <Banner variant="error" data-testid="notice">
          Delivery failed for some recipients.
        </Banner>
      ) : null}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Invite a member</DialogTitle>
          <button type="button" data-testid="fail" onClick={() => setFailed(true)}>
            Send invitation
          </button>
        </DialogContent>
      </Dialog>
    </>
  );
}

/**
 * A page whose failure lands under the open face that caused it, with a
 * trigger inside the alert. `expanded` stands for the face that trigger
 * opened: drawn outside the alert, focus inside it.
 */
function HandPage() {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <button type="button" data-testid="door" onClick={() => setOpen(true)}>
        Invite
      </button>
      {failed ? (
        <Banner variant="error" data-testid="notice">
          Some invitations are pending.
          <button type="button" data-testid="hand" aria-expanded={expanded}>
            Invite again
          </button>
        </Banner>
      ) : null}
      <button type="button" data-testid="face-hand" onClick={() => setExpanded((was) => !was)}>
        Cancel
      </button>
      <button type="button" data-testid="beside">
        Invite again
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Invite a member</DialogTitle>
          <button type="button" data-testid="fail" onClick={() => setFailed(true)}>
            Send invitation
          </button>
        </DialogContent>
      </Dialog>
    </>
  );
}

function byTestId(id: string): HTMLElement {
  const found = document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (found === null) throw new Error(`no ${id}`);
  return found;
}

const press = (id: string): void => act(() => byTestId(id).click());
const focus = (id: string): void => act(() => byTestId(id).focus());
/** Past the page's settling after a close, and past a hand's rest once it has left. */
const settle = (): Promise<void> =>
  act(() => new Promise<void>((resolve) => setTimeout(resolve, SENTENCE_AFTER_CLOSE_MS + 200)));

/** Mounts the page, fails under the open face and closes it: the closing interval is running. */
function closedOverAHand(): { under: HTMLElement; leave: () => void } {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <I18nextProvider i18n={localeTestInstance("ja")}>
        <HandPage />
      </I18nextProvider>,
    ),
  );
  press("door");
  press("fail");
  const under = byTestId("notice");
  expect(under.closest('[aria-hidden="true"]')).not.toBeNull();
  press("dialog-close");
  return {
    under,
    leave: () => {
      act(() => root.unmount());
      container.remove();
    },
  };
}

describe("Banner — an alert that entered under a face, with a hand inside it", () => {
  it("stays the same node while focus is on its control, and is drawn once focus has been out for the interval", async () => {
    const { under, leave } = closedOverAHand();
    focus("hand");
    await settle();
    expect(byTestId("notice")).toBe(under);
    expect(document.activeElement).toBe(byTestId("hand"));

    focus("door");
    expect(byTestId("notice")).toBe(under);
    await settle();
    const spoken = byTestId("notice");
    expect(spoken).not.toBe(under);
    expect(under.isConnected).toBe(false);

    press("door");
    press("dialog-close");
    await settle();
    expect(byTestId("notice")).toBe(spoken);
    leave();
  });

  it("stays the same node while a face its trigger opened is open, focus being in that face", async () => {
    const { under, leave } = closedOverAHand();
    press("face-hand");
    focus("face-hand");
    expect(byTestId("hand").getAttribute("aria-expanded")).toBe("true");
    await settle();
    expect(byTestId("notice")).toBe(under);

    // Focus moves inside the open face: still a hand in the alert.
    focus("beside");
    await settle();
    expect(byTestId("notice")).toBe(under);

    press("face-hand");
    focus("door");
    expect(byTestId("notice")).toBe(under);
    await settle();
    expect(byTestId("notice")).not.toBe(under);
    leave();
  });

  it("does not count focus falling from its control to the body as the hand leaving", async () => {
    const { under, leave } = closedOverAHand();
    focus("hand");
    act(() => byTestId("hand").blur());
    expect(document.activeElement).toBe(document.body);
    await settle();
    expect(byTestId("notice")).toBe(under);

    focus("hand");
    await settle();
    act(() => byTestId("hand").blur());
    await settle();
    expect(byTestId("notice")).toBe(under);

    focus("door");
    await settle();
    expect(byTestId("notice")).not.toBe(under);
    leave();
  });

  it("does not count focus falling to the body from a face its trigger opened as the hand leaving", async () => {
    const { under, leave } = closedOverAHand();
    press("face-hand");
    focus("face-hand");
    // The face's own button is pressed: the face closes and focus lands nowhere.
    press("face-hand");
    act(() => byTestId("face-hand").blur());
    expect(byTestId("hand").getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(document.body);
    await settle();
    expect(byTestId("notice")).toBe(under);

    focus("door");
    await settle();
    expect(byTestId("notice")).not.toBe(under);
    leave();
  });
});

/**
 * The settling clock is the module's, so each test's fake clock starts well
 * past where the last one stopped: the page is settled when a test begins.
 */
let clock = Date.now() + 60 * 60_000;
const startClock = (): void => {
  clock += 10 * 60_000;
  vi.useFakeTimers({ now: clock });
};
const pass = (ms: number): void => act(() => void vi.advanceTimersByTime(ms));

/** A page whose failure lands after the face has left, outside it. */
let failLater: () => void = () => {};
function LatePage() {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  failLater = () => setFailed(true);
  return (
    <>
      <button type="button" data-testid="door" onClick={() => setOpen(true)}>
        Change limit
      </button>
      {failed ? (
        <Banner variant="error" data-testid="notice">
          Unable to send.
        </Banner>
      ) : null}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Limit</DialogTitle>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** A page whose failure lands in the same commit the face leaves in. */
function SameCommitPage() {
  const [open, setOpen] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      <button type="button" data-testid="door" onClick={() => setOpen(true)}>
        Invite
      </button>
      {failed ? (
        <Banner variant="error" data-testid="notice">
          Delivery failed for some recipients.
        </Banner>
      ) : null}
      {/* Drawn only while open, as the invite modal is: it leaves in the commit that closes it. */}
      <Dialog open={open} onOpenChange={setOpen}>
        {open ? (
          <DialogContent>
            <DialogTitle>Invite a member</DialogTitle>
            <button
              type="button"
              data-testid="fail-and-close"
              onClick={() => {
                setFailed(true);
                setOpen(false);
              }}
            >
              Send invitation
            </button>
          </DialogContent>
        ) : null}
      </Dialog>
    </>
  );
}

/** Two faces, one over the other; the failure lands under both. */
function StackedPage() {
  const [lower, setLower] = useState(false);
  const [upper, setUpper] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <>
      <button type="button" data-testid="door" onClick={() => setLower(true)}>
        Settings
      </button>
      {failed ? (
        <Banner variant="error" data-testid="notice">
          Unable to save.
        </Banner>
      ) : null}
      <Dialog open={lower} onOpenChange={setLower}>
        <DialogContent data-testid="lower">
          <DialogTitle>Settings</DialogTitle>
          <button type="button" data-testid="upper-door" onClick={() => setUpper(true)}>
            Review
          </button>
          <button type="button" data-testid="close-lower" onClick={() => setLower(false)}>
            Close
          </button>
        </DialogContent>
      </Dialog>
      <Dialog open={upper} onOpenChange={setUpper}>
        <DialogContent data-testid="upper">
          <DialogTitle>Confirmation</DialogTitle>
          <button
            type="button"
            data-testid="fail-upper"
            onClick={() => {
              setFailed(true);
              setUpper(false);
            }}
          >
            Save
          </button>
        </DialogContent>
      </Dialog>
    </>
  );
}

/*
 * The fake clock below runs the module's settling clock an hour and more
 * ahead of the real one: a test on the real clock placed after this block
 * would find the page unsettled.
 */
describe("Banner — an alert that entered as a face closed (D-370, D-442)", () => {
  let leave: () => void = () => {};
  const mount = (page: ReturnType<typeof LatePage>): void => {
    startClock();
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() =>
      root.render(<I18nextProvider i18n={localeTestInstance("ja")}>{page}</I18nextProvider>),
    );
    leave = () => {
      act(() => root.unmount());
      container.remove();
    };
  };
  afterEach(() => {
    leave();
    pageIsLoading(false);
    act(() => void vi.runAllTimers());
    vi.useRealTimers();
  });

  it("under the face: the same node until focus has rested the longer rest after the close, then a new node once; a stand-alone alert and a later close owe nothing", () => {
    mount(<FailingPage />);
    const standing = byTestId("standing");
    press("door");
    press("fail");
    const under = byTestId("notice");
    expect(under.closest('[aria-hidden="true"]')).not.toBeNull();

    press("dialog-close");
    // Past the closing interval: no longer the moment it is drawn.
    pass(NOTICE_AFTER_CLOSE_MS + 100);
    expect(byTestId("notice")).toBe(under);
    // Focus that moves before it has rested asks for the longer rest again.
    focus("standing-hand");
    pass(SENTENCE_AFTER_CLOSE_MS - 1);
    expect(byTestId("notice")).toBe(under);
    pass(1);
    const spoken = byTestId("notice");
    expect(spoken).not.toBe(under);
    expect(under.isConnected).toBe(false);
    expect(spoken.getAttribute("role")).toBe("alert");
    expect(spoken.textContent).toBe("Delivery failed for some recipients.");
    expect(byTestId("standing")).toBe(standing);

    press("door");
    press("dialog-close");
    pass(SENTENCE_WAITS_AT_MOST_MS);
    expect(byTestId("notice")).toBe(spoken);
  });

  it("under the face: not while a load runs, and no later than the longest wait from the face leaving", () => {
    mount(<FailingPage />);
    press("door");
    press("fail");
    const under = byTestId("notice");
    pageIsLoading(true);
    press("dialog-close");
    pass(SENTENCE_WAITS_AT_MOST_MS - 1);
    expect(byTestId("notice")).toBe(under);
    pass(1);
    expect(byTestId("notice")).not.toBe(under);
  });

  it("in the closing interval: enters with no role, and is drawn as an alert once when the page has settled", () => {
    mount(<LatePage />);
    press("door");
    press("dialog-close");
    pass(100);
    act(() => failLater());
    const entered = byTestId("notice");
    expect(entered.getAttribute("role")).toBeNull();
    expect(entered.textContent).toBe("Unable to send.");
    pass(SENTENCE_AFTER_CLOSE_MS);
    const spoken = byTestId("notice");
    expect(spoken).not.toBe(entered);
    expect(spoken.getAttribute("role")).toBe("alert");
    pass(SENTENCE_WAITS_AT_MOST_MS);
    expect(byTestId("notice")).toBe(spoken);
  });

  it("with the load the face was closed on: enters with no role, waits for the load to land and rest", () => {
    mount(<LatePage />);
    press("door");
    pageIsLoading(true);
    press("dialog-close");
    pass(SENTENCE_AFTER_CLOSE_MS + 500);
    act(() => failLater());
    const entered = byTestId("notice");
    expect(entered.getAttribute("role")).toBeNull();
    pageIsLoading(false);
    pass(SENTENCE_AFTER_CLOSE_MS - 1);
    expect(byTestId("notice")).toBe(entered);
    pass(1);
    expect(byTestId("notice").getAttribute("role")).toBe("alert");
  });

  it("in the commit the load of the close lands in, past the closing interval: enters with no role, drawn once settled", () => {
    mount(<LatePage />);
    press("door");
    pageIsLoading(true);
    press("dialog-close");
    pass(NOTICE_AFTER_CLOSE_MS + 200);
    act(() => {
      pageIsLoading(false);
      failLater();
    });
    const entered = byTestId("notice");
    expect(entered.getAttribute("role")).toBeNull();
    pass(SENTENCE_AFTER_CLOSE_MS);
    expect(byTestId("notice")).not.toBe(entered);
    expect(byTestId("notice").getAttribute("role")).toBe("alert");
  });

  it("in the commit the face leaves in: has its role taken away at commit, drawn once settled", () => {
    mount(<SameCommitPage />);
    press("door");
    press("fail-and-close");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    const entered = byTestId("notice");
    expect(entered.getAttribute("role")).toBeNull();
    pass(SENTENCE_AFTER_CLOSE_MS + 100);
    expect(byTestId("notice")).not.toBe(entered);
    expect(byTestId("notice").getAttribute("role")).toBe("alert");
  });

  it("under two faces: is drawn once the lower face, leaving inside the upper face's close, has settled", () => {
    mount(<StackedPage />);
    press("door");
    press("upper-door");
    press("fail-upper");
    const under = byTestId("notice");
    expect(under.closest('[aria-hidden="true"]')).not.toBeNull();
    pass(50);
    press("close-lower");
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    pass(SENTENCE_AFTER_CLOSE_MS + 100);
    expect(byTestId("notice")).not.toBe(under);
    expect(byTestId("notice").getAttribute("role")).toBe("alert");
  });

  it("past the closing interval with no load of the close, an alert enters as an alert and is not drawn again", () => {
    mount(<LatePage />);
    press("door");
    press("dialog-close");
    pass(NOTICE_AFTER_CLOSE_MS + 100);
    act(() => failLater());
    const entered = byTestId("notice");
    expect(entered.getAttribute("role")).toBe("alert");
    pass(SENTENCE_WAITS_AT_MOST_MS);
    expect(byTestId("notice")).toBe(entered);
  });
});
