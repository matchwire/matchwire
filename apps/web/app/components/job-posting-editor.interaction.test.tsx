// @vitest-environment jsdom
import { JOB_POSTING_VERSION, jobPostingSchema, normalizeSkillTerm } from "@matchwire/schema";
import { act, useState } from "react";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  endComposition,
  inputByTestId,
  pressEnter,
  setInputValue,
  withMountedDom,
} from "../testing/ime-interaction-test-utils";
import { JobPostingEditor, SkillChipsField } from "./job-posting-editor";
import { COMPOSITION_END_GUARD_MS } from "./search/ime-guard";

const HITS = [{ display: "TypeScript" }, { display: "React" }];

const changed = vi.fn<(lane: "required" | "preferred", values: readonly string[]) => void>();

function SkillHarness({ initialRequired = [] }: { initialRequired?: readonly string[] }) {
  const [required, setRequired] = useState<readonly string[]>(initialRequired);
  const [preferred, setPreferred] = useState<readonly string[]>([]);
  // The production closure's fold: normalized-key membership across both lanes.
  const duplicate = (name: string) => {
    const key = normalizeSkillTerm(name);
    return [...required, ...preferred].some((held) => normalizeSkillTerm(held) === key);
  };
  return (
    <>
      <SkillChipsField
        label="Required skills"
        values={required}
        isDuplicate={duplicate}
        onChange={(next) => {
          changed("required", next);
          setRequired(next);
        }}
        testId="posting-skills-required"
      />
      <SkillChipsField
        label="Preferred skills"
        values={preferred}
        isDuplicate={duplicate}
        onChange={(next) => {
          changed("preferred", next);
          setPreferred(next);
        }}
        testId="posting-skills-preferred"
      />
    </>
  );
}

/** `useFetcher` needs a data router — stub the host route plus `/api/skills`. */
function harness(initialRequired?: readonly string[]) {
  const Stub = createRoutesStub([
    {
      path: "/jobs",
      Component: () => (
        <I18nextProvider i18n={jaTestInstance()}>
          <SkillHarness initialRequired={initialRequired} />
        </I18nextProvider>
      ),
    },
    {
      path: "/api/skills",
      loader: ({ request }) => {
        // Query-aware like the real aggregate: substring match on the fold.
        const query = new URL(request.url).searchParams.get("q") ?? "";
        const key = normalizeSkillTerm(query);
        return { hits: HITS.filter((hit) => normalizeSkillTerm(hit.display).includes(key)) };
      },
    },
  ]);
  return <Stub initialEntries={["/jobs"]} />;
}

afterEach(() => {
  changed.mockClear();
  vi.useRealTimers();
});

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

/** Real-timer wait until the lane's listbox contains the given text. */
async function settleText(lane: string, text: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (byTestId(`${lane}-listbox`)?.textContent?.includes(text) !== true) {
    if (Date.now() > deadline) throw new Error(`listbox never showed ${text}`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

/** Give the 300ms search debounce a beat — for asserting something stays absent. */
async function debounceBeat(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
}

async function fillBoth(container: HTMLElement) {
  const required = inputByTestId(container, "posting-skills-required-input");
  const preferred = inputByTestId(container, "posting-skills-preferred-input");
  await setInputValue(required, "TypeScript");
  await setInputValue(preferred, "Terraform");
  return { required, preferred };
}

it("SkillChipsField ignores three IME sequences and commits only plain Enter in both lanes (AC4)", async () => {
  await withMountedDom(harness(), async (container) => {
    const inputs = await fillBoth(container);
    await pressEnter(inputs.required, { isComposing: true });
    await pressEnter(inputs.preferred, { isComposing: true });
    expect(changed).not.toHaveBeenCalled();
    expect(inputs.required.value).toBe("TypeScript");
    expect(inputs.preferred.value).toBe("Terraform");
  });

  await withMountedDom(harness(), async (container) => {
    const inputs = await fillBoth(container);
    const required = await pressEnter(inputs.required, { keyCode: 229 });
    const preferred = await pressEnter(inputs.preferred, { keyCode: 229 });
    expect(required.defaultPrevented).toBe(true);
    expect(preferred.defaultPrevented).toBe(true);
    expect(changed).not.toHaveBeenCalled();
  });

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_000);
  await withMountedDom(harness(), async (container) => {
    const inputs = await fillBoth(container);
    await endComposition(inputs.required);
    vi.setSystemTime(1_100);
    await endComposition(inputs.preferred);

    const requiredLeftWindowAt = 1_000 + COMPOSITION_END_GUARD_MS;
    vi.setSystemTime(requiredLeftWindowAt - 1);
    await pressEnter(inputs.required);
    await pressEnter(inputs.preferred);
    expect(changed).not.toHaveBeenCalled();

    // Each lane owns its combobox: required has left its window while preferred has not.
    vi.setSystemTime(requiredLeftWindowAt);
    await pressEnter(inputs.required);
    await pressEnter(inputs.preferred);
    expect(changed).toHaveBeenCalledExactlyOnceWith("required", ["TypeScript"]);
    expect(inputs.required.value).toBe("");
    expect(inputs.preferred.value).toBe("Terraform");

    vi.setSystemTime(1_100 + COMPOSITION_END_GUARD_MS);
    await pressEnter(inputs.preferred);
    expect(changed).toHaveBeenLastCalledWith("preferred", ["Terraform"]);
    expect(changed).toHaveBeenCalledTimes(2);
  });
  vi.useRealTimers();
  changed.mockClear();

  await withMountedDom(harness(), async (container) => {
    const inputs = await fillBoth(container);
    const required = await pressEnter(inputs.required);
    const preferred = await pressEnter(inputs.preferred);
    expect(required.defaultPrevented).toBe(true);
    expect(preferred.defaultPrevented).toBe(true);
    expect(changed.mock.calls).toEqual([
      ["required", ["TypeScript"]],
      ["preferred", ["Terraform"]],
    ]);
    expect(inputs.required.value).toBe("");
    expect(inputs.preferred.value).toBe("");
  });
});

it("suggests existing terms in both lanes and uses their display spelling on selection (AC1)", async () => {
  await withMountedDom(harness(), async (container) => {
    const required = inputByTestId(container, "posting-skills-required-input");
    await setInputValue(required, "types");
    await settleText("posting-skills-required", "TypeScript");
    await act(async () => {
      byTestId("posting-skills-required-option-0")?.click();
    });
    // The pick appends the aggregate's display spelling, not the typed text.
    expect(changed).toHaveBeenLastCalledWith("required", ["TypeScript"]);
    expect(required.value).toBe("");
    expect(byTestId("posting-skills-required-chips")?.textContent).toContain("TypeScript");

    await setInputValue(inputByTestId(container, "posting-skills-preferred-input"), "rea");
    await settleText("posting-skills-preferred", "React");
    await act(async () => {
      byTestId("posting-skills-preferred-option-0")?.click();
    });
    expect(changed).toHaveBeenLastCalledWith("preferred", ["React"]);
  });
});

/** The suggestions resource's zero-hit answer, echoing the asked title. */
const emptySuggestions = ({ request }: { request: Request }) => ({
  title: new URL(request.url).searchParams.get("title") ?? "",
  hits: [],
});

function editorHarness(
  fields: Record<string, unknown> = {},
  staff: {
    interviewers: { personId: string; name: string }[];
    memberOptions: { personId: string; name: string; avatarUrl: null }[];
  } = { interviewers: [], memberOptions: [] },
) {
  const posting = jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Accounting staff",
    description: "Monthly close",
    hiringOrganization: { name: "Harukawa" },
    ...fields,
  });
  const Stub = createRoutesStub([
    {
      path: "/jobs/x",
      Component: () => (
        <I18nextProvider i18n={jaTestInstance()}>
          <JobPostingEditor
            initialPosting={posting}
            version={1}
            result={undefined}
            jobId="00000000-0000-0000-0000-000000000001"
            published={false}
            viewerPersonId="00000000-0000-4000-8000-000000000001"
            initialPeople={{
              owners: [
                { personId: "00000000-0000-0000-0000-0000000000aa", name: "Hajime Hoshino" },
              ],
              interviewers: staff.interviewers,
            }}
            tellFilled={0}
            organizationName="Harukawa"
            companyIntro={null}
            memberOptions={staff.memberOptions}
          />
        </I18nextProvider>
      ),
    },
    { path: "/candidates/count", loader: () => ({ count: 0 }) },
    {
      path: "/api/skills",
      loader: ({ request }) => {
        const key = normalizeSkillTerm(new URL(request.url).searchParams.get("q") ?? "");
        return { hits: HITS.filter((hit) => normalizeSkillTerm(hit.display).includes(key)) };
      },
    },
    { path: "/api/certifications", loader: () => ({ hits: [] }) },
    { path: "/api/occupation-suggestions", loader: emptySuggestions },
  ]);
  return <Stub initialEntries={["/jobs/x"]} />;
}

/** React controlled selects need the native value setter plus a change event. */
async function setSelectValue(select: HTMLSelectElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(select, value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

it.each([2, 3])(
  "respects the search limit with %i job occupations after loading",
  async (count) => {
    const occupations = Array.from({ length: count }, (_, i) => ({
      id: `00000000-0000-4000-8000-00000000000${i}`,
      name: `Occupation ${i}`,
    }));
    await withMountedDom(editorHarness({ occupations }), async (container) => {
      expect(inputByTestId(container, "posting-occupations-input").disabled).toBe(count === 3);
    });
  },
);

it("adds a language and level, reports duplicate choices live and clears the error on removal", async () => {
  await withMountedDom(editorHarness(), async (container) => {
    // The empty state opens with the add door only.
    expect(byTestId("posting-language-row-0")).toBeNull();
    await act(async () => {
      byTestId("posting-language-add")?.click();
    });
    const input0 = inputByTestId(container, "posting-language-code-0-input");
    // The closed vocabulary settles synchronously through searchRows.
    await setInputValue(input0, "日本語");
    await act(async () => {
      byTestId("posting-language-code-0-option-0")?.click();
    });
    expect(input0.value).toBe("日本語");
    const level0 = container.querySelector<HTMLSelectElement>(
      "[data-testid='posting-language-level-0']",
    );
    if (level0 === null) throw new Error("level select missing");
    await setSelectValue(level0, "business");
    expect(level0.value).toBe("business");

    // A second row picking the SAME language flags the LATER row, live.
    await act(async () => {
      byTestId("posting-language-add")?.click();
    });
    const input1 = inputByTestId(container, "posting-language-code-1-input");
    await setInputValue(input1, "日本語");
    await act(async () => {
      byTestId("posting-language-code-1-option-0")?.click();
    });
    expect(byTestId("posting-language-duplicate-1")?.textContent).toBe(
      "この言語は既に追加されています",
    );
    expect(byTestId("posting-language-duplicate-0")).toBeNull();

    // Removing the first row resolves the duplicate; one row remains.
    await act(async () => {
      byTestId("posting-language-remove-0")?.click();
    });
    expect(byTestId("posting-language-row-1")).toBeNull();
    expect(byTestId("posting-language-duplicate-0")).toBeNull();
    expect(inputByTestId(container, "posting-language-code-0-input").value).toBe("日本語");
  });
});

const CERT_HITS = [
  { display: "AWS Certified Solutions Architect" },
  { display: "IT Fundamentals" },
];

function CertChipsHarness({ initial = [] }: { initial?: readonly string[] }) {
  const [values, setValues] = useState<readonly string[]>(initial);
  // The production closure's fold: single-lane normalized-key membership.
  const duplicate = (name: string) => {
    const key = normalizeSkillTerm(name);
    return values.some((held) => normalizeSkillTerm(held) === key);
  };
  return (
    <SkillChipsField
      label="Certifications"
      values={values}
      isDuplicate={duplicate}
      onChange={(next) => {
        changed("required", next);
        setValues(next);
      }}
      testId="posting-certifications"
      searchPath="/api/certifications"
      createLabel={(name) => `Register ${name}`}
      removeLabel={(name) => `Remove ${name}`}
    />
  );
}

function certHarness(initial?: readonly string[]) {
  const Stub = createRoutesStub([
    {
      path: "/jobs",
      Component: () => (
        <I18nextProvider i18n={jaTestInstance()}>
          <CertChipsHarness initial={initial} />
        </I18nextProvider>
      ),
    },
    {
      path: "/api/certifications",
      loader: ({ request }) => {
        const query = new URL(request.url).searchParams.get("q") ?? "";
        const key = normalizeSkillTerm(query);
        return {
          hits: CERT_HITS.filter((hit) => normalizeSkillTerm(hit.display).includes(key)),
        };
      },
    },
  ]);
  return <Stub initialEntries={["/jobs"]} />;
}

it("suggests certifications from /api/certifications and supports adding existing labels and removing chips", async () => {
  await withMountedDom(certHarness(), async (container) => {
    await setInputValue(inputByTestId(container, "posting-certifications-input"), "aws");
    await settleText("posting-certifications", "AWS Certified Solutions Architect");
    await act(async () => {
      byTestId("posting-certifications-option-0")?.click();
    });
    // The pick appends the aggregate's display spelling, not the typed text.
    expect(changed).toHaveBeenLastCalledWith("required", ["AWS Certified Solutions Architect"]);
    expect(byTestId("posting-certifications-chips")?.textContent).toContain(
      "AWS Certified Solutions Architect",
    );

    // The chip's remove door takes it back out.
    await act(async () => {
      byTestId("posting-certifications-remove-0")?.click();
    });
    expect(changed).toHaveBeenLastCalledWith("required", []);
    expect(byTestId("posting-certifications-chips")).toBeNull();
  });
});

it("rejects normalized duplicates on both creation and selection (AC3)", async () => {
  // The production editor, so the guard is JobPostingEditor's own closure.
  const held = {
    skillRequirements: [
      { name: "TypeScript", necessity: "required" },
      { name: "React", necessity: "preferred" },
    ],
    skills: ["TypeScript", "React"],
  };
  await withMountedDom(editorHarness(held), async (container) => {
    const required = inputByTestId(container, "posting-skills-required-input");
    // Full-width respelling of the held chip: no create row may ever appear,
    // and the colliding hit is dropped, so the settled list never mounts.
    await setInputValue(required, "Ｔｙｐｅｓｃｒｉｐｔ");
    await debounceBeat();
    expect(byTestId("posting-skills-required-create")).toBeNull();
    expect(byTestId("posting-skills-required-listbox")).toBeNull();

    // Enter has no row to activate — the chips stay exactly as they were.
    await pressEnter(required);
    const chips = byTestId("posting-skills-required-chips");
    expect(chips?.querySelectorAll("li")).toHaveLength(1);
    expect(chips?.textContent).toContain("TypeScript");

    // The OTHER lane is guarded by the same cross-lane key set.
    const preferred = inputByTestId(container, "posting-skills-preferred-input");
    await setInputValue(preferred, "typescript");
    await debounceBeat();
    expect(byTestId("posting-skills-preferred-create")).toBeNull();
    expect(byTestId("posting-skills-preferred-listbox")).toBeNull();
    await pressEnter(preferred);
    const preferredChips = byTestId("posting-skills-preferred-chips");
    expect(preferredChips?.querySelectorAll("li")).toHaveLength(1);

    // And the other way round: a respelling of the preferred lane's chip
    // offers nothing in the required lane.
    await setInputValue(required, "ｒｅａｃｔ");
    await debounceBeat();
    expect(byTestId("posting-skills-required-create")).toBeNull();
    expect(byTestId("posting-skills-required-listbox")).toBeNull();
  });
});

it("deduplicates conflict replacements by folded key and keeps both lanes disjoint", async () => {
  const posting = jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Accounting staff",
    description: "Monthly close",
    hiringOrganization: { name: "Harukawa" },
    skillRequirements: [
      { name: "Monthly close", necessity: "required" },
      { name: "Excel", necessity: "preferred" },
    ],
    skills: ["Monthly close", "Excel"],
  });
  const resolved = vi.fn();
  const Stub = createRoutesStub([
    {
      path: "/jobs/x",
      Component: () => (
        <I18nextProvider i18n={jaTestInstance()}>
          <JobPostingEditor
            initialPosting={posting}
            version={1}
            result={undefined}
            jobId="00000000-0000-0000-0000-000000000001"
            published={false}
            viewerPersonId="00000000-0000-4000-8000-000000000001"
            initialPeople={{ owners: [], interviewers: [] }}
            tellFilled={0}
            organizationName="Harukawa"
            companyIntro={null}
            memberOptions={[]}
            importReview={{
              publicFacts: [],
              briefMaterials: [],
              openQuestions: [],
              conflicts: [
                {
                  sourceId: "00000000-0000-0000-0000-0000000000d1",
                  sourceLabel: "https://example.com/jd",
                  entryKey: "skills:required",
                  field: "skillsRequired",
                  currentValue: ["Monthly close"],
                  // A full-width spelling of TypeScript duplicates a value in the batch. A
                  // fold respelling of the OTHER lane's Excel — both drop.
                  draftValue: [
                    "TypeScript",
                    "ｔｙｐｅ　ｓｃｒｉｐｔ",
                    " ＥＸＣＥＬ ",
                    "Bookkeeping",
                  ],
                },
              ],
              summary: { publicFacts: 0, briefMaterials: 0, openQuestions: 0, conflicts: 1 },
            }}
            onResolveImport={resolved}
          />
        </I18nextProvider>
      ),
    },
    { path: "/candidates/count", loader: () => ({ count: 0 }) },
    { path: "/api/occupation-suggestions", loader: emptySuggestions },
  ]);
  await withMountedDom(<Stub initialEntries={["/jobs/x"]} />, async () => {
    // The conflict row names the posting field it would change.
    expect(byTestId("review-conflict-skills:required")?.textContent).toContain("必須スキル");
    await act(async () => {
      byTestId("import-take-skills:required")?.click();
    });
    const requiredChips = byTestId("posting-skills-required-chips");
    // The chip shows the skill name followed by “Remove” (D-234), so
    // read the name without the button.
    const chipName = (chip: Element): string =>
      Array.from(chip.childNodes)
        .flatMap((node) => (node instanceof HTMLElement ? Array.from(node.childNodes) : [node]))
        .filter((node) => !(node instanceof HTMLButtonElement))
        .map((node) => node.textContent ?? "")
        .join("")
        .trim();
    const requiredNames = Array.from(requiredChips?.querySelectorAll("li") ?? []).map(chipName);
    expect(requiredNames).toEqual(["TypeScript", "Bookkeeping"]);
    // The preferred lane is untouched, and the two lanes stay disjoint on the
    // normalizeSkillTerm key.
    const preferredChips = byTestId("posting-skills-preferred-chips");
    const preferredNames = Array.from(preferredChips?.querySelectorAll("li") ?? []).map(chipName);
    expect(preferredNames).toEqual(["Excel"]);
    const requiredKeys = requiredNames.map(normalizeSkillTerm);
    for (const key of preferredNames.map(normalizeSkillTerm)) {
      expect(requiredKeys).not.toContain(key);
    }
    expect(resolved).toHaveBeenCalledWith({
      sourceId: "00000000-0000-0000-0000-0000000000d1",
      entryKey: "skills:required",
      resolution: "applied",
    });
  });
});

const SRE_ID = "00000000-0000-4000-8000-00000000a001";
/** The suggestion route's hit (the meaning-based choke's `{ id, name, exact }`); the editor lifts `id` and `name` only. */
const SRE_SUGGESTION = { id: SRE_ID, name: "Site Reliability Engineer", exact: false };

function suggestionsHarness(requested: string[], saved: FormData[]) {
  const posting = jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Accounting staff",
    description: "Monthly close",
    hiringOrganization: { name: "Harukawa" },
  });
  const Stub = createRoutesStub([
    {
      path: "/jobs/x",
      action: async ({ request }) => {
        saved.push(await request.formData());
        return { ok: true, version: 2 };
      },
      Component: () => (
        <I18nextProvider i18n={jaTestInstance()}>
          <JobPostingEditor
            initialPosting={posting}
            version={1}
            result={undefined}
            jobId="00000000-0000-0000-0000-000000000001"
            published={false}
            viewerPersonId="00000000-0000-4000-8000-000000000001"
            initialPeople={{
              owners: [
                { personId: "00000000-0000-0000-0000-0000000000aa", name: "Hajime Hoshino" },
              ],
              interviewers: [],
            }}
            tellFilled={0}
            organizationName="Harukawa"
            companyIntro={null}
            memberOptions={[]}
          />
        </I18nextProvider>
      ),
    },
    { path: "/candidates/count", loader: () => ({ count: 0 }) },
    { path: "/api/skills", loader: () => ({ hits: [] }) },
    { path: "/api/certifications", loader: () => ({ hits: [] }) },
    {
      path: "/api/occupation-suggestions",
      loader: ({ request }) => {
        const title = new URL(request.url).searchParams.get("title") ?? "";
        requested.push(title);
        return { title, hits: title === "SRE" ? [SRE_SUGGESTION] : [] };
      },
    },
  ]);
  return <Stub initialEntries={["/jobs/x"]} />;
}

/** Real-timer wait until the predicate holds (the debounce plus the stub's settle). */
async function settleUntil(predicate: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`${what} never settled`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
}

it("requests title suggestions once after 300ms and includes only selected { id, name } pairs in draft and save payloads", async () => {
  const requested: string[] = [];
  const saved: FormData[] = [];
  await withMountedDom(suggestionsHarness(requested, saved), async (container) => {
    // The mounted title reads once; a zero-hit reply draws no row.
    await settleUntil(() => requested.length === 1, "the initial read");
    expect(requested).toEqual(["Accounting staff"]);
    await debounceBeat();
    expect(byTestId("posting-occupations-suggestions")).toBeNull();

    await setInputValue(inputByTestId(container, "posting-title"), "SRE");
    // Nothing reads before the debounce settles.
    expect(requested).toEqual(["Accounting staff"]);
    await settleUntil(
      () => byTestId("posting-occupations-suggestions") !== null,
      "the SRE suggestion row",
    );
    expect(requested).toEqual(["Accounting staff", "SRE"]);
    expect(byTestId("posting-occupations-suggestions")?.textContent).toContain(
      "タイトルからの候補",
    );
    // The row draws the name alone — no sub-line says which spelling matched.
    expect(byTestId("posting-occupations-suggestion-0")?.textContent).toBe(
      "＋Site Reliability Engineer",
    );

    // Pressing lifts the candidate into the draft as the staff's registered
    // value — and reads nothing: the row is draft state, not a request.
    await act(async () => {
      byTestId("posting-occupations-suggestion-0")?.click();
    });
    expect(byTestId("posting-occupations-chip-0")?.textContent).toContain(
      "Site Reliability Engineer",
    );
    expect(byTestId("posting-occupations-suggestions")).toBeNull();
    await debounceBeat();
    expect(requested).toEqual(["Accounting staff", "SRE"]);

    // The save payload carries exactly the pressed candidate as `{ id, name }`.
    await act(async () => {
      byTestId("posting-save")?.click();
    });
    await settleUntil(() => saved.length === 1, "the save");
    const posting = JSON.parse(String(saved[0]?.get("posting"))) as {
      title: string;
      occupations?: unknown;
    };
    expect(posting.title).toBe("SRE");
    expect(posting.occupations).toEqual([{ id: SRE_ID, name: "Site Reliability Engineer" }]);
    // After the action the router revalidates the fetcher's load on its own —
    // the same title again, never a different one, and never a write.
    await debounceBeat();
    expect(requested.slice(2).every((title) => title === "SRE")).toBe(true);
  });
});

it("discards results for other titles and skips empty titles", async () => {
  const requested: string[] = [];
  await withMountedDom(suggestionsHarness(requested, []), async (container) => {
    await settleUntil(() => requested.length === 1, "the initial read");
    const title = inputByTestId(container, "posting-title");
    await setInputValue(title, "SRE");
    await settleUntil(
      () => byTestId("posting-occupations-suggestions") !== null,
      "the SRE suggestion row",
    );

    // A new title makes the SRE reply stale at once — before its own read fires.
    await setInputValue(title, "Accounting");
    expect(byTestId("posting-occupations-suggestions")).toBeNull();
    await settleUntil(() => requested.length === 3, "the Accounting read");
    expect(requested).toEqual(["Accounting staff", "SRE", "Accounting"]);
    expect(byTestId("posting-occupations-suggestions")).toBeNull();

    // An emptied title reads nothing and shows nothing.
    await setInputValue(title, "   ");
    await debounceBeat();
    expect(requested).toEqual(["Accounting staff", "SRE", "Accounting"]);
    expect(byTestId("posting-occupations-suggestions")).toBeNull();
  });
});

it("accepts JPY/YEAR input in tens of thousands and saves full yen", async () => {
  const saved: FormData[] = [];
  await withMountedDom(suggestionsHarness([], saved), async (container) => {
    const min = inputByTestId(container, "posting-salary-min");
    await setInputValue(min, "800");
    // The field displays stored yen amounts in units of 10,000 yen.
    expect(min.value).toBe("800");
    await act(async () => {
      byTestId("posting-save")?.click();
    });
    await settleUntil(() => saved.length === 1, "the save");
    const posting = JSON.parse(String(saved[0]?.get("posting"))) as { baseSalary?: unknown };
    expect(posting.baseSalary).toEqual({ currency: "JPY", min: 8000000, unit: "YEAR" });
  });
});

/** A key's press of the hand: the focus is on it, and `click()` makes the click a key makes (it counts no pointer press). */
async function pressHeld(testId: string): Promise<void> {
  await act(async () => {
    const hand = byTestId(testId);
    hand?.focus();
    hand?.click();
  });
}

it("focuses the next skill row after removal or the add field after the last chip", async () => {
  await withMountedDom(harness(["TypeScript", "React"]), async (container) => {
    await pressHeld("posting-skills-required-remove-0");
    // React now stands first; its row holds the focus and is no control.
    const seat = byTestId("posting-skills-required-chip-0")?.closest("li");
    expect(seat?.textContent).toContain("React");
    expect(document.activeElement).toBe(seat);
    expect(seat?.getAttribute("tabindex")).toBe("-1");
    expect(seat?.className.split(" ")).toContain("outline-none");

    await pressHeld("posting-skills-required-remove-0");
    expect(byTestId("posting-skills-required-chips")).toBeNull();
    expect(document.activeElement).toBe(inputByTestId(container, "posting-skills-required-input"));
  });
});

it("focuses the next interviewer row after removal or the add selector after the last chip", async () => {
  const staff = [
    { personId: "00000000-0000-0000-0000-0000000000b1", name: "Ji Tsukioka" },
    { personId: "00000000-0000-0000-0000-0000000000b2", name: "San Hinata" },
  ];
  await withMountedDom(
    editorHarness(
      {},
      {
        interviewers: staff,
        memberOptions: staff.map((person) => ({ ...person, avatarUrl: null })),
      },
    ),
    async () => {
      await pressHeld("people-interviewers-remove-0");
      const seat = byTestId("people-interviewers-name-0")?.closest("li");
      expect(seat?.textContent).toContain("San Hinata");
      expect(document.activeElement).toBe(seat);
      expect(seat?.getAttribute("tabindex")).toBe("-1");
      expect(seat?.className.split(" ")).toContain("outline-none");

      await pressHeld("people-interviewers-remove-0");
      expect(byTestId("people-interviewers-name-0")).toBeNull();
      expect(document.activeElement).toBe(byTestId("people-interviewers-add"));
    },
  );
});
