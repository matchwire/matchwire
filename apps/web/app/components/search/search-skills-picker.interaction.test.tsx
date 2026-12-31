// @vitest-environment jsdom
import { act, useState } from "react";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { withMountedDom } from "../../testing/ime-interaction-test-utils";
import { SearchSkillsPicker } from "./search-skills-picker";

/**
 * The band's skill chips pass on the focus their × held (`chip-remove-focus.ts`):
 * the picker marks each row as a seat and names its search field. The picking
 * and the vocabulary are `search-band.interaction.test.tsx`'s.
 */

function Host() {
  const [skills, setSkills] = useState(["Go", "Kubernetes"]);
  return <SearchSkillsPicker value={skills} onChange={setSkills} data-testid="skills" />;
}

it("focuses the next chip row after removal or the add field after the final chip", async () => {
  const Stub = createRoutesStub([
    { path: "/search", Component: Host },
    // The picker's `useFetcher` reads the vocabulary route.
    { path: "/api/job-skills", loader: () => ({ hits: [] }) },
  ]);
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/search"]} />
    </I18nextProvider>,
    async (container) => {
      const byTestId = (testId: string) =>
        container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
      // A key's press of the hand: the focus is on it, and `click()` makes the click a key makes (it counts no pointer press).
      const pressRemove = async (): Promise<void> => {
        await act(async () => {
          const remove = byTestId("skills-chip-0-remove");
          remove?.focus();
          remove?.click();
        });
      };

      await pressRemove();
      // Kubernetes now stands first; its row holds the focus and is no control.
      const seat = byTestId("skills-chip-0");
      expect(seat?.textContent).toContain("Kubernetes");
      expect(document.activeElement).toBe(seat);
      expect(seat?.getAttribute("tabindex")).toBe("-1");
      expect(seat?.className.split(" ")).toContain("outline-none");

      await pressRemove();
      expect(byTestId("skills-chip-0")).toBeNull();
      expect(document.activeElement).toBe(byTestId("skills-input"));
    },
  );
});
