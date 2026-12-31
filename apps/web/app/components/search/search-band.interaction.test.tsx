// @vitest-environment jsdom
import { FULL_OFFICE_FREQUENCY } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { setInputValue as setValue } from "../../testing/ime-interaction-test-utils";
import { CONDITIONS_EMPLOYMENT_TYPE_ORDER } from "../conditions/conditions-module";
import { SearchBand, type SearchBandProps } from "./search-band";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

/** What the stubbed vocabulary answers for any query: hits, or nothing (a vocabulary miss). */
let skillHits: Array<{ display: string }> = [];

async function mount(props: Partial<SearchBandProps>): Promise<void> {
  const noop = () => undefined;
  const full: SearchBandProps = {
    occupations: [],
    onOccupationsChange: noop,
    locations: [],
    onLocationsChange: noop,
    salaryRows: [],
    onSalaryRowsChange: noop,
    officeFrequency: FULL_OFFICE_FREQUENCY,
    onOfficeFrequencyChange: noop,
    employmentOptions: [],
    employmentTypes: [],
    onEmploymentTypesChange: noop,
    skills: [],
    onSkillsChange: noop,
    ...props,
  };
  const router = createMemoryRouter(
    [
      { path: "/search", element: <SearchBand {...full} /> },
      // The skills picker's `useFetcher` reads the vocabulary route.
      { path: "/api/job-skills", loader: () => ({ hits: skillHits }) },
    ],
    { initialEntries: ["/search"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  skillHits = [];
});

const byTestId = (testId: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);

/** Real-timer wait until `probe` holds (the 300ms debounced search has settled). */
async function waitFor(probe: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`${what} never happened`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

function skillsInput(): HTMLInputElement {
  const element = byTestId("search-band-skills-input");
  if (!(element instanceof HTMLInputElement)) throw new Error("skills input missing");
  return element;
}

async function pressEnter(target: EventTarget): Promise<void> {
  await act(async () => {
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
  });
}

const chip = (type: string): HTMLButtonElement => {
  const node = container.querySelector(`[data-testid="search-band-emp-${type}"]`);
  if (!(node instanceof HTMLButtonElement)) throw new Error(`chip ${type} missing`);
  return node;
};

describe("SearchBand employment chips", () => {
  it("renders all five fixed-vocabulary chips with count 0 when the facet options are empty", async () => {
    await mount({ employmentOptions: [] });
    const chips = [...container.querySelectorAll('[data-testid^="search-band-emp-"]')];
    expect(chips.map((node) => node.getAttribute("data-testid"))).toEqual(
      CONDITIONS_EMPLOYMENT_TYPE_ORDER.map((type) => `search-band-emp-${type}`),
    );
    for (const type of CONDITIONS_EMPLOYMENT_TYPE_ORDER) {
      expect(chip(type).textContent).toContain("0");
      expect(chip(type).getAttribute("aria-pressed")).toBe("false");
    }
  });

  it("each chip wears coarse-hit-target itself and stays a pill (D-277)", async () => {
    await mount({ employmentOptions: [], employmentTypes: ["FULL_TIME"] });
    for (const type of CONDITIONS_EMPLOYMENT_TYPE_ORDER) {
      const classes = chip(type).className.split(/\s+/);
      expect(classes).toEqual(expect.arrayContaining(["coarse-hit-target", "rounded-full"]));
    }
  });

  it("annotates present facet values with their counts while absent values stay at 0", async () => {
    await mount({ employmentOptions: [{ value: "FULL_TIME", count: 12 }] });
    expect(chip("FULL_TIME").textContent).toContain("12");
    expect(chip("INTERN").textContent).toContain("0");
  });

  it("counts wear fg-muted on pressed and unpressed chips alike — the chip tints when pressed or hovered (§4, D-206)", async () => {
    await mount({
      employmentTypes: ["FULL_TIME"],
      employmentOptions: [
        { value: "FULL_TIME", count: 12 },
        { value: "INTERN", count: 3 },
      ],
    });
    expect(chip("FULL_TIME").getAttribute("aria-pressed")).toBe("true");
    expect(chip("INTERN").getAttribute("aria-pressed")).toBe("false");
    for (const [type, count] of [
      ["FULL_TIME", "12"],
      ["INTERN", "3"],
    ] as const) {
      expect(chip(type).innerHTML, type).not.toContain("text-fg-faint");
      expect(chip(type).querySelector("span.text-fg-muted")?.textContent, type).toBe(count);
    }
  });

  it("a corpus-absent type is still selectable — clicking it reports the override to the host", async () => {
    const onEmploymentTypesChange = vi.fn();
    await mount({ employmentOptions: [], onEmploymentTypesChange });
    await act(async () => {
      chip("INTERN").click();
    });
    expect(onEmploymentTypesChange).toHaveBeenCalledExactlyOnceWith(["INTERN"]);
  });

  it("clicking a pressed chip toggles it off", async () => {
    const onEmploymentTypesChange = vi.fn();
    await mount({ employmentTypes: ["FULL_TIME", "INTERN"], onEmploymentTypesChange });
    expect(chip("FULL_TIME").getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      chip("FULL_TIME").click();
    });
    expect(onEmploymentTypesChange).toHaveBeenCalledExactlyOnceWith(["INTERN"]);
  });

  it("the last pressed chip cannot be released: no write, the conditions page's sentence appears, and the next accepted edit clears it", async () => {
    const onEmploymentTypesChange = vi.fn();
    await mount({ employmentTypes: ["FULL_TIME"], onEmploymentTypesChange });
    const note = () => container.querySelector('[data-testid="search-band-emp-min-note"]');
    expect(note()).toBeNull();
    await act(async () => {
      chip("FULL_TIME").click();
    });
    expect(onEmploymentTypesChange).not.toHaveBeenCalled();
    expect(note()?.textContent).toBe("希望する雇用形態は1つ以上必要です。最後の1つは外せません。");
    await act(async () => {
      chip("INTERN").click();
    });
    expect(note()).toBeNull();
    expect(onEmploymentTypesChange).toHaveBeenCalledExactlyOnceWith(["FULL_TIME", "INTERN"]);
  });

  it("an accepted edit reports the SET in display order regardless of click order", async () => {
    const onEmploymentTypesChange = vi.fn();
    await mount({ employmentTypes: ["INTERN"], onEmploymentTypesChange });
    await act(async () => {
      chip("FULL_TIME").click();
    });
    expect(onEmploymentTypesChange).toHaveBeenCalledExactlyOnceWith(["FULL_TIME", "INTERN"]);
  });
});

describe("SearchBand layout", () => {
  const groupIds = () =>
    Array.from(container.querySelectorAll('[data-testid^="search-band-group-"]')).map((node) =>
      node.getAttribute("data-testid")?.replace("search-band-group-", ""),
    );

  it("orders the five groups occ → skl → office → loc → sal in the DOM (AC6)", async () => {
    await mount({});
    expect(groupIds()).toEqual(["occ", "skl", "office", "loc", "sal"]);
  });

  it("stacks occ/skl/office and loc/sal in two sibling columns (AC6)", async () => {
    await mount({});
    const group = (id: string) => {
      const node = container.querySelector(`[data-testid="search-band-group-${id}"]`);
      if (!(node instanceof HTMLElement)) throw new Error(`group ${id} missing`);
      return node;
    };
    const left = group("occ").parentElement;
    const right = group("loc").parentElement;
    expect(left).not.toBeNull();
    expect(right).not.toBeNull();
    expect(group("skl").parentElement).toBe(left);
    expect(group("office").parentElement).toBe(left);
    expect(group("sal").parentElement).toBe(right);
    expect(left).not.toBe(right);
    expect(left?.parentElement).toBe(right?.parentElement);
    // Column order in the DOM matches the visual order: left before right.
    expect(left?.nextElementSibling).toBe(right);
  });

  it("heads the locations group with the conditions page's word (AC7)", async () => {
    await mount({});
    const heading = container.querySelector('[data-testid="search-band-group-loc"] h3');
    expect(heading?.textContent).toBe("勤務地");
    expect(container.innerHTML).not.toContain("希望条件に");
    // The band never links out to the preferences page.
    expect(container.querySelector('a[href="/conditions"]')).toBeNull();
  });
});

// Each goes in the pull request that supersedes the decision it names.
describe("SearchBand says nothing about itself", () => {
  it("holds its groups and the employment row, with no note around or inside them (D-101, D-102)", async () => {
    await mount({});
    const band = byTestId("search-band");
    const groups = [...(band?.querySelectorAll("section") ?? [])];
    expect(
      [band, band?.lastElementChild, ...groups].map((box) =>
        [...(box?.children ?? [])].map(({ tagName }) => tagName).join(" "),
      ),
      "the notes of the override band are retired (D-101, D-102)",
    ).toEqual([
      "DIV DIV",
      "SPAN BUTTON BUTTON BUTTON BUTTON BUTTON",
      "H3 DIV",
      "H3 DIV",
      "H3 DIV",
      "H3 DIV",
      "H3 DIV",
    ]);
  });

  it("the office group offers its six days and nothing that resets them (D-150)", async () => {
    await mount({ officeFrequency: { min: "office_1_2_days", max: "office_3_4_days" } });
    const hands = byTestId("search-band-group-office")?.querySelectorAll("button") ?? [];
    expect(
      [...hands].map((hand) => hand.textContent),
      "the button that resets the office days is retired (D-150)",
    ).toEqual([
      "出社なし(フルリモート)",
      "出社は月に数回まで",
      "出社は週1〜2日",
      "出社は週3〜4日",
      "毎日出社でかまわないが、家庭や体調などで在宅にできる環境は必要",
      "毎日出社でかまわない",
    ]);
  });
});

describe("SearchBand skills section (D-133)", () => {
  it("shows unrestricted skills and a closed list without a selection", async () => {
    await mount({});
    expect(byTestId("search-band-skills")?.textContent).toContain("スキルを限定しない");
    expect(byTestId("search-band-skills-chip-0")).toBeNull();
    expect(byTestId("search-band-skills-listbox")).toBeNull();
  });

  it("a vocabulary hit becomes a chip: typing go offers Go, picking it reports [Go] (AC2)", async () => {
    skillHits = [{ display: "Go" }, { display: "Golang" }];
    const onSkillsChange = vi.fn();
    await mount({ onSkillsChange });
    await setValue(skillsInput(), "go");
    await waitFor(() => byTestId("search-band-skills-option-0") !== null, "skill hits");
    expect(byTestId("search-band-skills-option-0")?.textContent).toBe("Go");
    expect(byTestId("search-band-skills-create")).toBeNull();
    await act(async () => {
      byTestId("search-band-skills-option-0")?.click();
    });
    expect(onSkillsChange).toHaveBeenCalledExactlyOnceWith(["Go"]);
  });

  it("a vocabulary miss shows only the quiet note — no create row — and Enter adds nothing (AC3)", async () => {
    skillHits = [];
    const onSkillsChange = vi.fn();
    await mount({ onSkillsChange });
    await setValue(skillsInput(), "Rust");
    await waitFor(() => byTestId("search-band-skills-empty-note") !== null, "empty note");
    expect(byTestId("search-band-skills-empty-note")?.textContent).toBe(
      "該当するスキルがありません",
    );
    expect(byTestId("search-band-skills-create")).toBeNull();
    expect(container.querySelectorAll("[role='option']")).toHaveLength(0);
    await pressEnter(skillsInput());
    expect(onSkillsChange).not.toHaveBeenCalled();
    expect(skillsInput().value).toBe("Rust");
  });

  it("a chosen skill renders as a chip whose × reports the rest; an already-chosen hit is not offered again", async () => {
    skillHits = [{ display: "Go" }, { display: "Kubernetes" }];
    const onSkillsChange = vi.fn();
    await mount({ skills: ["Go"], onSkillsChange });
    expect(byTestId("search-band-skills")?.textContent).not.toContain("スキルを限定しない");
    expect(byTestId("search-band-skills-chip-0")?.textContent).toContain("Go");
    await setValue(skillsInput(), "k");
    await waitFor(() => byTestId("search-band-skills-option-0") !== null, "skill hits");
    // Go is already a chip, so the list offers Kubernetes alone.
    expect(
      [...container.querySelectorAll("[role='option']")].map((node) => node.textContent),
    ).toEqual(["Kubernetes"]);
    const remove = byTestId("search-band-skills-chip-0-remove");
    if (!(remove instanceof HTMLButtonElement)) throw new Error("chip × missing");
    expect(remove.getAttribute("aria-label")).toBe("Goを外す");
    // Check the visible “Remove” label and the larger touch target (D-237).
    expect(remove.textContent).toBe("外す");
    expect(remove.className.split(" ")).toContain("coarse-hit-target");
    await act(async () => {
      remove.click();
    });
    expect(onSkillsChange).toHaveBeenCalledExactlyOnceWith([]);
  });
});
