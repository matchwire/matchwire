import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { DelegationLedger, type DelegationLedgerData } from "./delegation-ledger";

function render(ledger: Partial<DelegationLedgerData> = {}): string {
  const data: DelegationLedgerData = {
    dormant: false,
    enabled: false,
    ...ledger,
  };
  const Stub = createRoutesStub([
    {
      path: "/host",
      Component: () => <DelegationLedger ledger={data} action="/api/settings-ai" />,
    },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/host"]} />
    </I18nextProvider>,
  );
}

const switchTag = (markup: string): string | null =>
  markup.match(/<button[^>]*data-testid="ledger-toggle-slots"[^>]*>/)?.[0] ?? null;

/** The state word beside the thumb, or null. */
const stateWord = (markup: string): string | null =>
  markup.match(/data-testid="ledger-state-slots">([^<]*)</)?.[1] ?? null;

function expectAccessibleNameFromHeading(buttonAttrs: string, markup: string) {
  const labelledBy = buttonAttrs.match(/aria-labelledby="([^"]+)"/)?.[1];
  expect(labelledBy).toBeTruthy();
  expect(markup).toContain(`<strong id="${labelledBy}"`);
}

describe("single ledger item", () => {
  it("shows only interview slots under the heading with one switch", () => {
    const markup = render();
    expect(markup).toContain("AIコーディネーターに任せること");
    expect(markup).toContain('data-testid="ledger-item-slots"');
    expect(markup).toContain("登録した都合に合う面接枠に自動で答える");
    // The name, the state word and role="switch" say who answers (D-143).
    const tag = switchTag(markup);
    expect(tag).not.toBeNull();
    expect(tag).toContain('role="switch"');
    expect(markup.match(/role="switch"/g)).toHaveLength(1);
  });

  it("wraps the switch in a text-free coarse-hit-target label linked to the button ID", () => {
    const markup = render();
    expect(markup.match(/role="switch"/g)).toHaveLength(1);
    // The wordless label wraps the switch and nothing else: no text node of its
    // own. Both tags are captured whole, so attribute order never matters.
    const wrapped = markup.match(
      /<label([^>]*)><button([^>]*)><span[^>]*><\/span><\/button><\/label>/,
    );
    expect(wrapped).not.toBeNull();
    const labelAttrs = wrapped?.[1] ?? "";
    const buttonAttrs = wrapped?.[2] ?? "";
    expect(labelAttrs).toContain('data-testid="ledger-toggle-slots-target"');
    expect(labelAttrs).toMatch(/class="[^"]*\bcoarse-hit-target\b[^"]*"/);
    const htmlFor = labelAttrs.match(/\bfor="([^"]+)"/)?.[1];
    expect(htmlFor).toBeTruthy();
    expect(buttonAttrs).toContain(`id="${htmlFor}"`);
    expect(buttonAttrs).toContain('role="switch"');
    expect(buttonAttrs).toContain('data-testid="ledger-toggle-slots"');
    // The accessible name still rides on the item's heading, not the empty label.
    expectAccessibleNameFromHeading(buttonAttrs, markup);
    // The track keeps its own geometry classes — the label grows, never the switch.
    expect(buttonAttrs).toMatch(/class="[^"]*\bh-5\b[^"]*\bw-9\b[^"]*"/);
    expect(buttonAttrs).not.toContain("coarse-hit-target");
  });

  it("reflects server state in aria-checked and status wording", () => {
    const off = render({ enabled: false });
    expect(switchTag(off)).toContain('aria-checked="false"');
    expect(stateWord(off)).toBe("自分で答える");
    const on = render({ enabled: true });
    expect(switchTag(on)).toContain('aria-checked="true"');
    expect(stateWord(on)).toBe("自動で答える");
  });
});

describe("ledger row layout", () => {
  it("wraps status and switch below long names without collapsing the name column", () => {
    const markup = render();
    const nameColumn = markup.match(/<div class="([^"]*)" data-testid="ledger-name-slots">/)?.[1];
    expect(nameColumn).toBeDefined();
    const nameClasses = nameColumn?.split(/\s+/) ?? [];
    // `min-w-0` lets a flex column shrink under its longest word: the word
    // then leaves the column and the row never wraps (D-299).
    expect(nameClasses).toContain("flex-1");
    expect(nameClasses.filter((name) => name.includes("min-w-"))).toEqual([]);
    expect(nameClasses).not.toContain("overflow-hidden");
    const row = markup.match(
      /<div class="([^"]*)"><div class="[^"]*" data-testid="ledger-name-slots">/,
    )?.[1];
    expect(row?.split(/\s+/)).toContain("flex-wrap");
    // The pair that moves keeps its own width.
    expect(markup).toMatch(
      /<div class="[^"]*\bshrink-0\b[^"]*"><span[^>]*data-testid="ledger-state-slots"/,
    );
  });
});

describe("dormant ledger (AC7)", () => {
  it("explains dormancy outside public mode while keeping the item and switch visible", () => {
    const markup = render({ dormant: true, enabled: true });
    expect(markup).toContain('data-testid="ledger-dormant-note"');
    expect(markup).toContain("転職意欲が未設定か「転職意欲なし」の間は、この設定は使われません。");
    // The item stays: hiding it is how the accident reproduces.
    expect(markup).toContain('data-testid="ledger-item-slots"');
    // The switch is live (no disabled attribute — the class list's
    // `disabled:` variants are styling, not state).
    expect(switchTag(markup)).not.toMatch(/\sdisabled(?:=""|\s|>)/);
  });

  it("omits the dormancy explanation in public mode", () => {
    expect(render()).not.toContain('data-testid="ledger-dormant-note"');
  });
});
