import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { bubbleClasses, MessageBubble } from "./message-bubbles";
import { candidateMessageActorLabel } from "./message-labels";

/**
 * The shared bubble visual varies only by viewer side,
 * classes by viewer side only, and the candidate-viewpoint actor label is a
 * fixed 4-value vocabulary that never names the counterpart. The route
 * halves are covered by route tests and the scout-room e2e.
 */

describe("bubbleClasses viewer-side behavior", () => {
  it("aligns employer messages right, agent messages dashed, and candidate messages left", () => {
    expect(bubbleClasses({ origin: "human", senderRole: "employer" }, "employer")).toContain(
      "self-end",
    );
    expect(bubbleClasses({ origin: "human", senderRole: "employer" }, "employer")).toContain(
      "bg-wire-tint",
    );
    expect(bubbleClasses({ origin: "human", senderRole: "candidate" }, "employer")).toContain(
      "self-start",
    );
    expect(bubbleClasses({ origin: "human", senderRole: "candidate" }, "employer")).toContain(
      "bg-surface",
    );
    const agent = bubbleClasses({ origin: "agent", senderRole: "employer" }, "employer");
    expect(agent).toContain("border-dashed");
    expect(agent).toContain("bg-transparent");
    expect(agent).toContain("self-end");
  });

  it("aligns the candidate's side right and the other party left without changing labels", () => {
    expect(bubbleClasses({ origin: "human", senderRole: "candidate" }, "candidate")).toContain(
      "self-end",
    );
    expect(bubbleClasses({ origin: "human", senderRole: "candidate" }, "candidate")).toContain(
      "bg-wire-tint",
    );
    expect(bubbleClasses({ origin: "human", senderRole: "employer" }, "candidate")).toContain(
      "self-start",
    );
    expect(bubbleClasses({ origin: "human", senderRole: "employer" }, "candidate")).toContain(
      "bg-surface",
    );
    const ownAgent = bubbleClasses({ origin: "agent", senderRole: "candidate" }, "candidate");
    expect(ownAgent).toContain("border-dashed");
    expect(ownAgent).toContain("self-end");
    const theirAgent = bubbleClasses({ origin: "agent", senderRole: "employer" }, "candidate");
    expect(theirAgent).toContain("border-dashed");
    expect(theirAgent).toContain("self-start");
  });

  it("an unresolvable sender (senderRole null) stays a counterpart-side filled bubble", () => {
    const cls = bubbleClasses({ origin: "human", senderRole: null }, "candidate");
    expect(cls).toContain("self-start");
    expect(cls).toContain("bg-surface");
  });
});

describe("MessageBubble meta line", () => {
  const render = (senderRole: "employer" | "candidate") =>
    renderToStaticMarkup(
      <MessageBubble
        message={{ id: "m1", body: "Hello", origin: "human", senderRole }}
        viewerRole="employer"
        senderLabel="Ao Hoshino"
        meta=" · 10/01 15:32"
      />,
    );

  it("the attribution line is fg-muted on the own-side wire-tint bubble and on the counterpart surface bubble alike (D-200)", () => {
    const own = render("employer");
    expect(own).toContain("bg-wire-tint");
    expect(own).toMatch(
      /<span class="mt-1 block text-fg-muted text-legend">Ao Hoshino · 10\/01 15:32<\/span>/,
    );
    expect(own).not.toContain("text-fg-faint");
    const theirs = render("candidate");
    expect(theirs).toContain("bg-surface");
    expect(theirs).toContain("text-fg-muted text-legend");
    expect(theirs).not.toContain("text-fg-faint");
  });
});

describe("candidateMessageActorLabel uses four anonymous values", () => {
  const t = jaTestInstance().getFixedT(null, "messages");

  it("self, own AI agent, other party and their AI agent", () => {
    expect(candidateMessageActorLabel(t, { origin: "human", senderRole: "candidate" })).toBe(
      "自分",
    );
    expect(candidateMessageActorLabel(t, { origin: "agent", senderRole: "candidate" })).toBe(
      "自分の代理人AI",
    );
    expect(candidateMessageActorLabel(t, { origin: "human", senderRole: "employer" })).toBe("先方");
    expect(candidateMessageActorLabel(t, { origin: "agent", senderRole: "employer" })).toBe(
      "先方の代理人AI",
    );
  });

  it("erased/unresolvable sender keeps the neutral fallback", () => {
    expect(candidateMessageActorLabel(t, { origin: "human", senderRole: null })).toBe(
      "退会したユーザー",
    );
  });
});
