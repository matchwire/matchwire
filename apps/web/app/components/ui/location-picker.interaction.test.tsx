// @vitest-environment jsdom
import { act, useState } from "react";
import { I18nextProvider } from "react-i18next";
import { expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { withMountedDom } from "../../testing/ime-interaction-test-utils";
import { LocationPicker } from "./location-picker";

function Host({ initial }: { initial: string[] }) {
  const [value, setValue] = useState<string[]>(initial);
  return (
    <LocationPicker value={value} onChange={setValue} initialCountry="JP" data-testid="picker" />
  );
}

function regionSelect(container: HTMLElement): HTMLSelectElement {
  const select = container.querySelector<HTMLSelectElement>('[data-testid="picker-region"]');
  if (select === null) throw new Error("region select missing");
  return select;
}

async function chooseRegion(select: HTMLSelectElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it("replaces a whole-country chip in place on region selection", async () => {
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <Host initial={["JP", "US"]} />
    </I18nextProvider>,
    async (container) => {
      expect(container.querySelector('[data-testid="picker-chip-JP"]')).not.toBeNull();

      await chooseRegion(regionSelect(container), "JP-13");

      // The whole-country chip is gone; the region stands in its place.
      expect(container.querySelector('[data-testid="picker-chip-JP"]')).toBeNull();
      const chips = [...container.querySelectorAll('[data-testid^="picker-chip-"]')].map((chip) =>
        chip.getAttribute("data-testid"),
      );
      expect(chips).toEqual(["picker-chip-JP-13", "picker-chip-US"]);
    },
  );
});

it("focuses the next chip row after removal or the country selector after the last chip", async () => {
  await withMountedDom(
    <I18nextProvider i18n={jaTestInstance()}>
      <Host initial={["JP", "US"]} />
    </I18nextProvider>,
    async (container) => {
      const pressRemove = async (entry: string): Promise<void> => {
        await act(async () => {
          const remove = container.querySelector<HTMLElement>(
            `[data-testid="picker-remove-${entry}"]`,
          );
          remove?.focus();
          remove?.click();
        });
      };

      await pressRemove("JP");
      const seat = container.querySelector('[data-testid="picker-chip-US"]')?.closest("li");
      expect(seat).not.toBeNull();
      expect(document.activeElement).toBe(seat);
      expect(seat?.getAttribute("tabindex")).toBe("-1");
      expect(seat?.className.split(" ")).toContain("outline-none");

      await pressRemove("US");
      expect(container.querySelector('[data-testid^="picker-chip-"]')).toBeNull();
      expect(document.activeElement).toBe(
        container.querySelector('[data-testid="picker-country"]'),
      );
    },
  );
});
