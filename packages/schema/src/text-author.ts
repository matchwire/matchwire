import { z } from "zod";

/**
 * Who writes the value of a text field (ADR-0073).
 *
 * - `candidate`: the person, or anything they typed or uploaded — a profile,
 *   a note, a material's label, a person's name.
 * - `company`: a member of the organization — a posting, a company name, a
 *   job title, a brief, a request's note, a staff member's name.
 * - `either`: text that either side may have written, depending on the row —
 *   a chat message, a snippet cut from one or a shared occupation name.
 *   Either side can add a name to the catalogue alongside dictionary entries.
 * - `matchwire`: the product — a cursor, a reference, a generated sentence.
 *
 * The author is the side whose action stores the value, not the side a field
 * is named after. Text that matchwire derives from one side's text (a search
 * snippet of a posting) keeps that side as its author.
 */
export const TEXT_AUTHORS = ["candidate", "company", "either", "matchwire"] as const;
export type TextAuthor = (typeof TEXT_AUTHORS)[number];

/**
 * A registry of its own and not Zod's global one, which is the only registry
 * that JSON Schema emission reads: a declaration adds nothing to an emitted
 * schema.
 */
const textAuthors = z.registry<{ author: TextAuthor }>();

/**
 * Declare who writes the text under `schema`: a string field, or an object or
 * array whose text fields all share one author. A declaration covers every
 * field below it that carries none of its own, so the nearest one wins.
 *
 * Returns a copy and leaves `schema` as it was, so one shared schema can be
 * declared differently at two fields. The copy validates and is emitted
 * exactly like the original. A check or a description added to the copy keeps
 * the declaration; a schema built from it with `extend`, `pick`, `omit` or
 * `partial` does not, and is declared again.
 */
export function writtenBy<Schema extends z.ZodType>(author: TextAuthor, schema: Schema): Schema {
  const declared = schema.clone();
  textAuthors.add(declared, { author });
  return declared;
}

/** The author declared on `schema` itself, or `undefined` when it carries none. */
export function textAuthorOf(schema: z.core.$ZodType): TextAuthor | undefined {
  return textAuthors.get(schema)?.author;
}
