import { describe, expect, it } from "vitest";
import {
  membersParamsWithPage,
  membersParamsWithTab,
  parseMembersSearch,
} from "./org-members-params";

describe("parseMembersSearch", () => {
  it("defaults: members tab, empty q, no role, no page", () => {
    expect(parseMembersSearch(new URLSearchParams())).toEqual({
      tab: "members",
      q: "",
      role: undefined,
      page: null,
    });
  });

  it("normalizes unknown tabs to members and trims q", () => {
    expect(parseMembersSearch(new URLSearchParams("tab=bogus&q=%20Hana%20"))).toEqual({
      tab: "members",
      q: "Hana",
      role: undefined,
      page: null,
    });
    expect(parseMembersSearch(new URLSearchParams("tab=invites"))?.tab).toBe("invites");
  });

  it("parses a valid role; empty means every role; an unknown one is malformed (400)", () => {
    expect(parseMembersSearch(new URLSearchParams("role=evaluator"))?.role).toBe("evaluator");
    expect(parseMembersSearch(new URLSearchParams("role="))?.role).toBeUndefined();
    expect(parseMembersSearch(new URLSearchParams("role=owner"))).toBeNull();
  });

  it("hands the raw page over unrounded", () => {
    expect(parseMembersSearch(new URLSearchParams("page=3"))?.page).toBe("3");
    expect(parseMembersSearch(new URLSearchParams("page=abc"))?.page).toBe("abc");
  });
});

describe("param builders", () => {
  it("a tab switch resets q/role/page (each tab is its own list), members is the bare URL", () => {
    expect(membersParamsWithTab("invites").toString()).toBe("tab=invites");
    expect(membersParamsWithTab("members").toString()).toBe("");
  });

  it("a page turn keeps tab/q/role, drops every other name, and spells page 1 by absence", () => {
    const current = new URLSearchParams("tab=invites&q=x&role=member&page=4&cursor=a");
    expect(membersParamsWithPage(current, 3).toString()).toBe("tab=invites&q=x&role=member&page=3");
    expect(membersParamsWithPage(current, 1).toString()).toBe("tab=invites&q=x&role=member");
    expect(membersParamsWithPage(new URLSearchParams("role=&q="), 2).toString()).toBe("page=2");
    expect(membersParamsWithPage(new URLSearchParams(), 1).toString()).toBe("");
  });
});
