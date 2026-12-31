// @vitest-environment jsdom
import { act, useState } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LIST_FRAME_PROPS,
  watchAnswerPressed,
  watchHandPressedInSection,
  watchHandPressedOnPage,
} from "./answer-leave-focus";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import {
  type FaceUnderTestProps,
  mountTriggerlessPage,
  type TriggerlessPage,
} from "./overlay-close-focus.test-helper";
import { settleOverlayOpenFocus } from "./overlay-open-focus.test-helper";

/**
 * An answer pressed on a card of a list, with no face opened: once the card
 * or row around the pressed hand has left the page, a focus nobody holds goes
 * to the frame the hand sat in — the tab panel, the list's named section —
 * and to the page's heading when the frame left with it. Frames inside one
 * another are tried from the innermost one still on the page. A card that stays
 * is not left. A focus a person or another hand
 * placed is never moved.
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLElement;
let page: TriggerlessPage | null = null;

beforeEach(() => {
  host = document.createElement("main");
  host.innerHTML = `
    <h1 tabindex="-1" data-testid="heading">Decisions</h1>
    <button type="button" data-testid="elsewhere">Other</button>
    <div role="tabpanel" tabindex="0" data-testid="tab-panel">
      <article data-testid="card"><button type="button" data-testid="hand">Answer</button></article>
      <article><button type="button" data-testid="next-hand">Answer</button></article>
    </div>
    <section aria-label="Reply required" data-testid="section">
      <article data-testid="section-card"><button type="button" data-testid="section-hand">Reply</button></article>
    </section>`;
  const section = host.querySelector<HTMLElement>('[data-testid="section"]');
  for (const [name, value] of Object.entries(LIST_FRAME_PROPS)) {
    section?.setAttribute(name === "tabIndex" ? "tabindex" : name, String(value));
  }
  document.body.appendChild(host);
});

afterEach(async () => {
  // A watch still standing is ended by the next press, made from `body`.
  (document.activeElement as HTMLElement | null)?.blur();
  watchAnswerPressed();
  await settle();
  page?.unmount();
  page = null;
  host.remove();
  window.history.replaceState({}, "", "/");
});

const byTestId = (id: string): HTMLElement => {
  const found = document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  if (found === null) throw new Error(`${id} missing`);
  return found;
};

/** The observer's turn, then the beat the hand waits before it moves focus. */
async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  await settleOverlayOpenFocus();
}

/** Focus the hand and say the answer was pressed, the way the send hooks do. */
function press(handId: string): HTMLElement {
  const hand = byTestId(handId);
  hand.focus();
  watchAnswerPressed();
  return hand;
}

describe("focus after an answer pressed on a card", () => {
  it("goes to the tab panel the hand sat in once its card has left, and from the panel to the heading", async () => {
    const panel = byTestId("tab-panel");
    press("hand");
    byTestId("card").remove();
    expect(document.activeElement).toBe(document.body);
    await settle();
    expect(document.activeElement).toBe(panel);
    // The panel holds the focus this hand placed: it is watched in turn.
    panel.remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("heading"));
  });

  it("goes to the heading when the tab panel left with the hand", async () => {
    press("hand");
    byTestId("tab-panel").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("heading"));
  });

  it("goes to the list's named section when the hand sat in one", async () => {
    press("section-hand");
    byTestId("section-card").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("section"));
  });

  it("outlives a hand that stopped taking focus while its row stayed, and lands once the row leaves", async () => {
    const hand = press("hand");
    // The browser drops the focus of a button its fading row took out of reach.
    hand.blur();
    await settle();
    expect(document.activeElement).toBe(document.body);
    byTestId("card").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("tab-panel"));
  });

  it("moves nothing for a card that stays and shows the answer where the hand was", async () => {
    const hand = press("hand");
    hand.remove();
    await settle();
    expect(document.activeElement).toBe(document.body);
    // The card leaving later, with the focus still nobody's, hands it on.
    byTestId("card").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("tab-panel"));
  });

  it("a row inside a card is not the card: the row leaving alone moves nothing", async () => {
    byTestId("card").innerHTML =
      '<ul><li data-testid="inner-row"><button type="button" data-testid="row-hand">Decline</button></li></ul>';
    press("row-hand");
    byTestId("inner-row").remove();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("a person who moved on after the hand left, while its card stays, is not followed", async () => {
    const hand = press("hand");
    hand.remove();
    const next = byTestId("next-hand");
    next.focus();
    byTestId("card").remove();
    next.blur();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("a row of a list is a box too: its hand leaving alone moves nothing, the row leaving lands on the section", async () => {
    byTestId("section-card").outerHTML =
      '<ul><li data-testid="band-row"><button type="button" data-testid="band-hand">Decline</button></li></ul>';
    const hand = press("band-hand");
    hand.remove();
    await settle();
    expect(document.activeElement).toBe(document.body);
    byTestId("band-row").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("section"));
  });

  it("places nothing while the hand stays on the page", async () => {
    const hand = press("hand");
    hand.blur();
    await settle();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("watches nothing when the answer was pressed with focus on body", async () => {
    watchAnswerPressed();
    byTestId("card").remove();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("does not follow a person who moved on before the hand left", async () => {
    press("hand");
    const next = byTestId("next-hand");
    next.focus();
    byTestId("card").remove();
    next.blur();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("leaves a focus placed in the beat after the hand left where it is", async () => {
    press("hand");
    byTestId("card").remove();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    const elsewhere = byTestId("elsewhere");
    elsewhere.focus();
    await settle();
    expect(document.activeElement).toBe(elsewhere);
  });

  it("moves nothing once the page is another one", async () => {
    press("hand");
    window.history.pushState({}, "", "/another-page");
    byTestId("card").remove();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("a hand that sits in no frame is not watched: the page it sits on lands by its own move", async () => {
    const hand = press("elsewhere");
    hand.remove();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("a hand inside an open face is that face's own: nothing is watched", async () => {
    const face = document.createElement("div");
    face.setAttribute("role", "dialog");
    face.tabIndex = -1;
    face.innerHTML = '<button type="button" data-testid="face-hand">Answer</button>';
    host.appendChild(face);
    press("face-hand");
    byTestId("face-hand").remove();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("a hand in a floating confirmation stands where its door stands: the door's frame takes the focus", async () => {
    const door = byTestId("hand");
    door.setAttribute("aria-controls", "confirm-face");
    const face = document.createElement("div");
    face.setAttribute("role", "dialog");
    face.id = "confirm-face";
    face.innerHTML = '<button type="button" data-testid="confirm">Confirm</button>';
    document.body.appendChild(face);
    press("confirm");
    // The face closes and returns to its door; then the card is hidden.
    face.remove();
    door.focus();
    await settle();
    expect(document.activeElement).toBe(door);
    byTestId("card").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("tab-panel"));
  });
});

describe("focus after an answer pressed inside nested frames", () => {
  /** A review that is a frame, holding two sections that are frames too. */
  beforeEach(() => {
    const review = document.createElement("section");
    review.setAttribute("aria-label", "Review import");
    review.dataset.testid = "review";
    review.innerHTML = `
      <button type="button" data-testid="review-hand">Skip all</button>
      <div role="group" aria-label="Skills" data-testid="inner">
        <button type="button" data-testid="inner-hand">Apply skills together</button>
        <ul>
          <li data-testid="first-card"><button type="button" data-testid="first-hand">Apply as is</button></li>
          <li><button type="button" data-testid="second-hand">Apply as is</button></li>
        </ul>
      </div>`;
    host.appendChild(review);
    for (const frame of [review, byTestId("inner")]) {
      frame.tabIndex = LIST_FRAME_PROPS.tabIndex;
      frame.setAttribute("data-list-frame", "");
    }
  });

  it("goes to the inner frame while it stays, and on to the outer one when the inner leaves later", async () => {
    press("first-hand");
    byTestId("first-card").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("inner"));
    byTestId("inner").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("review"));
  });

  it("goes to the outer frame when the inner one left with the card", async () => {
    press("first-hand");
    byTestId("inner").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("review"));
  });

  it("a hand that is no card's — a section's own — is its own box: leaving with its section lands on the outer frame", async () => {
    press("inner-hand");
    byTestId("inner").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("review"));
  });

  it("goes to the heading when every frame left", async () => {
    press("first-hand");
    byTestId("review").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("heading"));
  });

  it("the outer frame's own hand lands on the outer frame when it leaves alone, and on the heading when the frame leaves", async () => {
    press("review-hand").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("review"));
    byTestId("review").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("heading"));
  });

  it("does not follow a person who moved on before the card left", async () => {
    press("first-hand");
    const next = byTestId("second-hand");
    next.focus();
    byTestId("first-card").remove();
    await settle();
    expect(document.activeElement).toBe(next);
  });
});

describe("a face closed over a list's named section", () => {
  let leave: () => void = () => undefined;
  function SectionRowFace({ open, onOpenChange, onCloseAutoFocus }: FaceUnderTestProps) {
    const [gone, setGone] = useState(false);
    leave = () => setGone(true);
    return (
      <>
        <section aria-label="Reply required" data-testid="row-section" {...LIST_FRAME_PROPS}>
          {gone ? null : (
            <button type="button" data-testid="row-door" onClick={() => onOpenChange(true)}>
              Row
            </button>
          )}
        </section>
        <Dialog open={open} onOpenChange={onOpenChange}>
          <DialogContent aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus}>
            <DialogTitle>Panel</DialogTitle>
          </DialogContent>
        </Dialog>
      </>
    );
  }

  it("a door that sat in the section, leaving after the close, hands focus to that section", async () => {
    const mounted = mountTriggerlessPage((props) => <SectionRowFace {...props} />);
    page = mounted;
    await mounted.openFrom("row-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(mounted.byTestId("row-door"));
    act(() => leave());
    await mounted.settleCloseFocus();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(mounted.byTestId("row-section"));
  });
});

describe("a hand pressed on a page with no section, whose answer replaces the face", () => {
  const pressOnPage = (): HTMLElement => {
    const hand = byTestId("elsewhere");
    hand.focus();
    watchHandPressedOnPage();
    return hand;
  };

  it("goes to the page's heading once the hand has left", async () => {
    pressOnPage().remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("heading"));
  });

  it("places nothing while the hand stays, and does not follow a person who moved on", async () => {
    const hand = pressOnPage();
    await settle();
    expect(document.activeElement).toBe(hand);
    byTestId("next-hand").focus();
    hand.remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("next-hand"));
  });

  it("moves nothing once the page is another one", async () => {
    const hand = pressOnPage();
    window.history.pushState({}, "", "/another-page");
    hand.remove();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });
});

describe("a hand pressed inside a named section, whose answer takes the hand off the page", () => {
  /** A named section inside the tab panel, the way a settings tab holds its lists. */
  const nestSection = (): void => {
    byTestId("card").outerHTML =
      '<section aria-label="Connected AI" tabindex="-1" data-list-frame="" data-testid="inner-section">' +
      '<ul><li data-testid="row"><button type="button" data-testid="row-hand">Revoke</button></li>' +
      '<li><button type="button" data-testid="other-hand">Revoke</button></li></ul></section>';
  };
  const pressInSection = (handId: string): HTMLElement => {
    const hand = byTestId(handId);
    hand.focus();
    watchHandPressedInSection();
    return hand;
  };

  it("goes to the section once the hand has left and the section stays", async () => {
    nestSection();
    pressInSection("row-hand");
    byTestId("row").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("inner-section"));
  });

  it("goes to the innermost frame still on the page when the section left with the hand", async () => {
    nestSection();
    pressInSection("row-hand");
    byTestId("inner-section").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("tab-panel"));
  });

  it("places nothing when the section left with the hand and no frame stands around it", async () => {
    pressInSection("section-hand");
    byTestId("section").remove();
    await settle();
    expect(document.activeElement).toBe(document.body);
  });

  it("places nothing while the hand stays, and leaves a focus the person placed where it is", async () => {
    nestSection();
    const hand = pressInSection("row-hand");
    await settle();
    expect(document.activeElement).toBe(hand);
    byTestId("other-hand").focus();
    byTestId("row").remove();
    await settle();
    expect(document.activeElement).toBe(byTestId("other-hand"));
  });

  it("a focus placed in the beat after the section left is not moved to the outer frame", async () => {
    nestSection();
    pressInSection("row-hand");
    byTestId("inner-section").remove();
    byTestId("elsewhere").focus();
    await settle();
    expect(document.activeElement).toBe(byTestId("elsewhere"));
  });
});
