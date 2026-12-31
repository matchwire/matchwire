import { homeStatusStripPoint } from "@matchwire/edition";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadStaffHome } from "./home-staff.server";
import type { StaffSession } from "./staff-session.server";

/** The server-side function tables of a build with a fragment at the point. */
const fragments = vi.hoisted(() => ({
  loads: {} as Record<string, unknown>,
  texts: {} as Record<string, unknown>,
}));
vi.mock("./edition-web-fragment-functions.server", () => ({
  get editionWebFragmentLoads() {
    return fragments.loads;
  },
  get editionWebFragmentTexts() {
    return fragments.texts;
  },
}));

const shell = vi.hoisted(() => ({ isEvaluator: false }));
vi.mock("./shell.server", () => ({
  loadStaffShellData: async () => ({
    onboarded: true,
    isAdmin: false,
    isEvaluator: shell.isEvaluator,
    matchingPaused: false,
  }),
  staffOnboardingStartPath: () => "/org/onboarding",
}));
vi.mock("./employer-decisions.server", () => ({
  listStaffDecisionsTop: async () => ({ advance: { entries: [] } }),
  loadStaffAdvanceVerdicts: async () => ({}),
  countStaffRoomPeopleByJob: async () => new Map(),
}));
vi.mock("./job-board.server", () => ({ loadJobBoardGroups: async () => [] }));
vi.mock("./avatar.server", () => ({ presignPersonAvatarUrls: async () => new Map() }));
vi.mock("./employer-day-one.server", () => ({ employerDayOneHref: async () => "/jobs/new" }));

const staff = {
  organizationId: "00000000-0000-4000-8000-000000000001",
  personId: "00000000-0000-4000-8000-000000000002",
} as unknown as StaffSession;
const request = new Request("http://localhost/org");

afterEach(() => {
  fragments.loads = {};
  shell.isEvaluator = false;
});

describe("loadStaffHome × home.status-strip", () => {
  it("calls load once with organizationId and personId for non-evaluators and indexes results by point id", async () => {
    const load = vi.fn(async () => ({ line: "x" }));
    fragments.loads = { [homeStatusStripPoint.id]: load };
    const home = await loadStaffHome(staff, request);
    expect(load.mock.calls).toStrictEqual([
      [{ organizationId: staff.organizationId, personId: staff.personId }],
    ]);
    expect((home as unknown as Record<string, unknown>)[homeStatusStripPoint.id]).toStrictEqual({
      line: "x",
    });
  });

  it("omits point keys and skips load for evaluators", async () => {
    shell.isEvaluator = true;
    const load = vi.fn(async () => ({ line: "x" }));
    fragments.loads = { [homeStatusStripPoint.id]: load };
    const home = await loadStaffHome(staff, request);
    expect(load).not.toHaveBeenCalled();
    expect(Object.hasOwn(home, homeStatusStripPoint.id)).toBe(false);
  });
});
