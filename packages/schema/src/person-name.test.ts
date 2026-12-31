import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { composePersonDisplayName, personDisplayNameSchema } from "./person-name";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

describe("composePersonDisplayName", () => {
  it("an explicit display name wins over the parts", () => {
    expect(
      composePersonDisplayName({
        displayName: "Display Name",
        familyName: "Yamada",
        givenName: "Hanako",
      }),
    ).toBe("Display Name");
  });

  it("joins the parts family → given with ONE U+0020", () => {
    expect(composePersonDisplayName({ familyName: "Yamada", givenName: "Hanako" })).toBe(
      "Yamada Hanako",
    );
    expect(composePersonDisplayName({ familyName: "Family", givenName: "Given" })).toBe(
      "Family Given",
    );
  });

  it("a lone part stands alone — no dangling separator", () => {
    expect(composePersonDisplayName({ familyName: "Yamada" })).toBe("Yamada");
    expect(composePersonDisplayName({ givenName: "Hanako" })).toBe("Hanako");
    expect(composePersonDisplayName({ familyName: "Yamada", givenName: null })).toBe("Yamada");
  });

  it("trims every input and treats blank as absent", () => {
    expect(
      composePersonDisplayName({ displayName: "  ", familyName: " Yamada ", givenName: "\t" }),
    ).toBe("Yamada");
    expect(composePersonDisplayName({ displayName: " Display ", givenName: "x" })).toBe("Display");
    expect(composePersonDisplayName({ displayName: "!  !" })).toBe("! !");
  });

  it("nothing to compose reads null (never an empty string)", () => {
    expect(composePersonDisplayName({})).toBeNull();
    expect(
      composePersonDisplayName({ displayName: "", familyName: null, givenName: "" }),
    ).toBeNull();
  });

  it("property: the composition never carries leading, trailing, or doubled whitespace", () => {
    const part = fc.option(fc.string({ maxLength: 12 }), { nil: null });
    fc.assert(
      fc.property(part, part, part, (displayName, familyName, givenName) => {
        const composed = composePersonDisplayName({ displayName, familyName, givenName });
        if (composed === null) return true;
        return composed === composed.trim() && !/\s\s/.test(composed) && composed !== "";
      }),
    );
  });
});

describe("personDisplayNameSchema", () => {
  it("drops leading and trailing whitespace", () => {
    expect(personDisplayNameSchema.parse(" Yamada Hanako ")).toBe("Yamada Hanako");
    expect(personDisplayNameSchema.parse("\tSettings Admin\n")).toBe("Settings Admin");
  });

  it("folds every run of whitespace to ONE U+0020 — the composition helper's own rule", () => {
    expect(personDisplayNameSchema.parse("Yamada　 　Hanako")).toBe("Yamada Hanako");
    expect(personDisplayNameSchema.parse("a \t\n b")).toBe("a b");
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (raw) => {
        const parsed = personDisplayNameSchema.safeParse(raw);
        if (!parsed.success) return raw.trim() === "";
        return parsed.data === parsed.data.trim() && !/\s\s/.test(parsed.data);
      }),
    );
  });

  it("refuses blank and refuses a name over the short-string ceiling (ADR-0153)", () => {
    expect(personDisplayNameSchema.safeParse("").success).toBe(false);
    expect(personDisplayNameSchema.safeParse(" \t ").success).toBe(false);
    expect(personDisplayNameSchema.safeParse("a".repeat(STRING_SHORT_MAX_LENGTH + 1)).success).toBe(
      false,
    );
    expect(personDisplayNameSchema.safeParse("€".repeat(STRING_SHORT_MAX_LENGTH)).success).toBe(
      true,
    );
  });
});
