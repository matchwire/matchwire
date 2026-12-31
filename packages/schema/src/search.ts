import { z } from "zod";
import { writtenBy } from "./text-author";

/**
 * The search-hit contract: the shape `search()` in `@matchwire/rag`
 * returns and every boundary (the MCP `search` tool's outputSchema, and the
 * EE edition's REST mirror and OpenAPI document) exposes. Defined once here so the boundaries can
 * never drift from each other (ADR-0065 posture: one shape, parsed at the
 * boundary). `@matchwire/rag` cannot depend the other way around, so its
 * `SearchHit` interface is the implementation twin — the MCP tool pins the
 * two together at compile time.
 */
export const searchHitSchema = z
  .strictObject({
    id: writtenBy("matchwire", z.string()).describe(
      "Search result excerpt ID for identifying this excerpt.",
    ),
    ownerType: z.enum(["person", "job"]).describe("What owns the chunk."),
    ownerId: writtenBy("matchwire", z.string()).describe("The owning persons.id / jobs.id."),
    section: writtenBy("matchwire", z.string()).describe(
      "The document section the chunk came from.",
    ),
    // A chunk of a resume or of a posting, by `ownerType`.
    text: writtenBy("either", z.string()).describe("The chunk text."),
    similarity: z.number().describe("Cosine similarity, 0..1."),
  })
  .describe("One semantic-search hit over resume and job-posting chunks.");

export type SearchHit = z.infer<typeof searchHitSchema>;
