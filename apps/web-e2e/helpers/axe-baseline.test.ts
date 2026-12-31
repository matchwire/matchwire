import { strict as assert } from "node:assert";
import { test } from "node:test";
import {
  addedBaselineFindings,
  axeProjects,
  compareAxeFindings,
  duplicateInventoryTargets,
  missingInventoryTargets,
  narrowedInventoryDrift,
  parseAxeBaseline,
  renderAxeBaseline,
  type AxeBaselineFinding,
  unpinnedInventoryTargets,
} from "./axe-baseline.ts";

const validScans = new Set(["staff-company"]);
const finding: AxeBaselineFinding = {
  scan: "staff-company",
  theme: "dark",
  viewport: "desktop",
  impact: "serious",
  rule: "button-name",
  target: "#save",
  issue: "#1401",
};

test("baseline requires an Issue ID and a live inventory target", () => {
  for (const issue of ["TODO", "#", "#0", "#01", "#1x"]) {
    assert.throws(
      () => parseAxeBaseline(renderAxeBaseline([{ ...finding, issue }]), validScans),
      /#<n>/,
    );
  }
  assert.throws(
    () => parseAxeBaseline(renderAxeBaseline([{ ...finding, scan: "retired" }]), validScans),
    /live scan/,
  );
});

test("baseline requires a desktop/mobile viewport on every line", () => {
  const line = renderAxeBaseline([finding]);
  assert.throws(
    () => parseAxeBaseline(line.replace(',"viewport":"desktop"', ""), validScans),
    /desktop\/mobile/,
  );
  assert.throws(
    () => parseAxeBaseline(line.replace('"viewport":"desktop"', '"viewport":"tablet"'), validScans),
    /desktop\/mobile/,
  );
  assert.match(line, /"viewport":"desktop"/);
});

test("the same finding at the other viewport is another finding, not a stale one", () => {
  const mobile = { ...finding, viewport: "mobile" as const };
  assert.deepEqual(parseAxeBaseline(renderAxeBaseline([finding, mobile]), validScans), [
    finding,
    mobile,
  ]);
  const compared = compareAxeFindings([mobile], [finding, mobile]);
  assert.deepEqual(compared.newFindings, []);
  assert.deepEqual(compared.staleFindings, [finding]);
});

test("baseline parser rejects duplicate and widened records", () => {
  const line = renderAxeBaseline([finding]);
  assert.throws(() => parseAxeBaseline(`${line}\n${line}`, validScans), /duplicate/);
  assert.throws(
    () => parseAxeBaseline(`${line.slice(0, -1)},"note":"waive"}`, validScans),
    /unknown fields note/,
  );
});

test("runtime comparison reports both new and stale findings", () => {
  const replacement = { ...finding, target: "#replacement" };
  const compared = compareAxeFindings([replacement], [finding]);
  assert.deepEqual(compared.newFindings, [replacement]);
  assert.deepEqual(compared.staleFindings, [finding]);
});

test("git ratchet accepts removals and rejects additions", () => {
  assert.deepEqual(addedBaselineFindings([], [finding]), []);
  assert.deepEqual(addedBaselineFindings([finding], []), [finding]);
});

test("inventory cardinality stays non-vacuous when the finding baseline is empty", () => {
  const expected = ["staff-company", "candidate-profile"];
  assert.deepEqual(missingInventoryTargets(new Set(expected), expected), []);
  assert.deepEqual(missingInventoryTargets(new Set(["staff-company"]), expected), [
    "candidate-profile",
  ]);
});

test("inventory identity pin rejects an unreviewed extra target", () => {
  const expected = ["staff-company", "candidate-profile"];
  assert.deepEqual(unpinnedInventoryTargets(new Set(expected), expected), []);
  assert.deepEqual(
    unpinnedInventoryTargets(new Set([...expected, "candidate-new-surface"]), expected),
    ["candidate-new-surface"],
  );
});

test("a face narrowing its viewports is drift unless the pin says the same list", () => {
  const every = { id: "staff-company", viewports: null };
  const narrowed = { id: "staff-org-ready", viewports: ["desktop"] };
  assert.deepEqual(
    narrowedInventoryDrift([every, narrowed], { "staff-org-ready": ["desktop"] }),
    [],
  );
  assert.deepEqual(narrowedInventoryDrift([every, narrowed], {}), [
    "staff-org-ready: narrowed to [desktop] without a pin",
  ]);
  assert.deepEqual(narrowedInventoryDrift([every, narrowed], { "staff-org-ready": ["mobile"] }), [
    "staff-org-ready: narrowed to [desktop] but pinned as [mobile]",
  ]);
  assert.deepEqual(narrowedInventoryDrift([every], { "staff-company": ["desktop"] }), [
    "staff-company: pinned as narrowed but scans every viewport",
  ]);
  assert.deepEqual(narrowedInventoryDrift([every], { retired: ["desktop"] }), [
    "retired: pinned as narrowed but not in the inventory",
  ]);
});

test("inventory duplicates are named once each, in order, and an unrepeated list is clean", () => {
  assert.deepEqual(duplicateInventoryTargets(["a", "b", "a"]), ["a"]);
  assert.deepEqual(duplicateInventoryTargets(["b", "a", "b", "a", "b"]), ["a", "b"]);
  assert.deepEqual(duplicateInventoryTargets(["a", "b"]), []);
  assert.deepEqual(duplicateInventoryTargets([]), []);
});

test("axeProjects keeps only the projects whose viewport the ledger's vocabulary knows", () => {
  const projects = [
    { name: "desktop-light", viewport: "desktop" },
    { name: "desktop-dark", viewport: "desktop" },
    { name: "mobile-light", viewport: "mobile" },
    { name: "mobile-dark", viewport: "mobile" },
    { name: "tablet-light", viewport: "tablet" },
    { name: "tablet-dark", viewport: "tablet" },
  ] as const;
  // Importing vrt-inventory.ts would load the seeder and its database package.
  // Run the axe config with `--list` to check the project names.
  assert.deepEqual(
    axeProjects(projects).map((project) => project.name),
    ["desktop-light", "desktop-dark", "mobile-light", "mobile-dark"],
  );
});
