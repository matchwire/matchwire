import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StatCard } from "./stat-card";

/** StatCard uses a 26px value step and faint supporting count copy. */
describe("StatCard", () => {
  it("renders label, the §10 stat value and the faint sub line", () => {
    const markup = renderToStaticMarkup(
      <StatCard label="Profile views in 30 days" value={12} sub="Change since last month: +3" />,
    );
    expect(markup).toContain("Profile views in 30 days");
    expect(markup).toContain("text-stat");
    expect(markup).toContain(">12<");
    expect(markup).toContain("text-fg-faint");
    expect(markup).toContain("Change since last month: +3");
  });

  it("omits the sub line when absent", () => {
    const markup = renderToStaticMarkup(<StatCard label="Unread" value={0} />);
    expect(markup).not.toContain("text-fg-muted text-sub");
  });
});
