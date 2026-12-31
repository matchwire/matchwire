export type ChunkSource = "resume" | "job";

export interface ChunkMetadata {
  /** Which document the chunk came from. */
  source: ChunkSource;
  /** Structural section, e.g. "summary", "work", "skills", "description". */
  section: string;
  /** Index of the chunk within its section (0 for single-chunk sections). */
  index: number;
}

export interface Chunk {
  text: string;
  metadata: ChunkMetadata;
}
