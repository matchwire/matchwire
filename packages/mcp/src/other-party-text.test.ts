import { writtenBy } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  OTHER_PARTY_TEXT_RULE,
  otherPartyOf,
  otherPartyTextFields,
  otherPartyTextFor,
  undeclaredTextFields,
} from "./other-party-text";

/** One shape with every construct a path is read through. */
const shape = {
  id: z.uuid(),
  title: writtenBy("company", z.string()).nullable(),
  note: writtenBy("candidate", z.string().max(10)).optional().describe("A note."),
  rows: z.array(
    z.strictObject({
      label: writtenBy("candidate", z.string()),
      body: writtenBy("either", z.string()),
      cursor: writtenBy("matchwire", z.string()),
      undeclared: z.string(),
    }),
  ),
  person: z
    .union([
      z.strictObject({ kind: z.literal("named"), name: writtenBy("candidate", z.string()) }),
      z.strictObject({ kind: z.literal("handle"), name: writtenBy("candidate", z.string()) }),
    ])
    .nullable(),
  posting: writtenBy(
    "company",
    z.strictObject({
      description: z.string(),
      contact: z.strictObject({ note: writtenBy("company", z.string()) }),
      itemRef: writtenBy("matchwire", z.string()),
      quote: writtenBy("candidate", z.string()),
    }),
  ),
  tags: z.record(z.string(), writtenBy("company", z.string())),
};

describe("the fields of an output schema that hold the other party's text", () => {
  it("lists, on the candidate realm, the company's and either side's", () => {
    expect(otherPartyTextFields(shape, otherPartyOf("candidate"))).toEqual([
      "title",
      "rows[].body",
      // One path for the object: what it covers below adds none of its own.
      "posting",
      "tags.*",
    ]);
  });

  it("lists, on the company realm, the candidate's and either side's", () => {
    expect(otherPartyTextFields(shape, otherPartyOf("employer"))).toEqual([
      "note",
      "rows[].label",
      "rows[].body",
      // Both options of the union stand at one path.
      "person.name",
      // A nearer declaration wins over the object's.
      "posting.quote",
    ]);
  });

  it("keeps a declaration through a check and a description added after it, and loses it to extend", () => {
    const declared = writtenBy("company", z.strictObject({ text: z.string() }));
    expect(otherPartyTextFields({ a: declared.describe("x") }, "company")).toEqual(["a"]);
    expect(
      otherPartyTextFields({ a: writtenBy("company", z.string()).min(1).max(5) }, "company"),
    ).toEqual(["a"]);
    expect(otherPartyTextFields({ a: declared.extend({ more: z.string() }) }, "company")).toEqual(
      [],
    );
  });

  it("declares a copy, so one shared schema takes two authors", () => {
    const shared = z.string().min(1);
    const fields = { mine: writtenBy("candidate", shared), theirs: writtenBy("company", shared) };
    expect(otherPartyTextFields(fields, "company")).toEqual(["theirs"]);
    expect(otherPartyTextFields({ shared }, "company")).toEqual([]);
  });

  it("adds nothing to the emitted JSON Schema", () => {
    const plain = z.strictObject({ title: z.string().min(1).describe("The title.") });
    const declared = writtenBy(
      "company",
      z.strictObject({
        title: writtenBy("company", z.string().min(1)).describe("The title."),
      }),
    );
    expect(z.toJSONSchema(declared)).toEqual(z.toJSONSchema(plain));
  });

  it("is one mark per schema and realm, or none", () => {
    expect(otherPartyTextFor({ title: shape.title }, "candidate")).toEqual({
      fields: ["title"],
      rule: OTHER_PARTY_TEXT_RULE,
    });
    expect(otherPartyTextFor({ title: shape.title }, "employer")).toBeNull();
  });
});

describe("the text fields that no declaration covers", () => {
  it("names a plain string, an element of an array and a field under a union, by path", () => {
    expect(
      undeclaredTextFields({
        title: z.string().min(1).max(80),
        tags: z.array(z.string()).optional(),
        entry: z.union([z.strictObject({ note: z.string().nullable() }), z.null()]),
      }),
    ).toEqual(["title", "tags[]", "entry.note"]);
  });

  it("passes a string under a declaration, its own or one above it", () => {
    expect(
      undeclaredTextFields({
        title: writtenBy("matchwire", z.string()).describe("A title."),
        posting: writtenBy(
          "company",
          z.strictObject({ body: z.string(), tags: z.array(z.string()) }),
        ),
      }),
    ).toEqual([]);
  });

  it("passes a string that is not free text: an id, an instant, an enum and a literal", () => {
    expect(
      undeclaredTextFields({
        id: z.uuid(),
        at: z.iso.datetime(),
        on: z.iso.date(),
        kind: z.enum(["a", "b"]),
        version: z.literal("1"),
        count: z.number(),
      }),
    ).toEqual([]);
  });

  it("holds a string to be free text whatever its pattern or check, and a type that admits any value", () => {
    expect(
      undeclaredTextFields({
        link: z.url(),
        mail: z.email(),
        lower: z.string().lowercase(),
        prefixed: z.string().startsWith("a"),
        label: z.string().regex(/^[\w ]{1,20}$/),
        reading: z.string().regex(/^[ァ-ヶー　 ]+$/),
        slug: z.string().regex(/^[a-z0-9-]+$/),
        code: z.string().regex(/^[A-Z]{2}$/),
        anything: z.unknown(),
        extra: z.record(z.string(), z.any()),
        counts: z.record(z.string().regex(/^[\w ]{1,20}$/), z.number()),
      }),
    ).toEqual([
      "link",
      "mail",
      "lower",
      "prefixed",
      "label",
      "reading",
      "slug",
      "code",
      "anything",
      "extra.*",
      "counts.*",
    ]);
  });

  it("passes a record whose keys are an enum or declared", () => {
    expect(
      undeclaredTextFields({
        byKind: z.record(z.enum(["a", "b"]), z.number()),
        bySurface: z.record(writtenBy("matchwire", z.string()), z.number()),
      }),
    ).toEqual([]);
  });
});
