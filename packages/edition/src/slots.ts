/**
 * The re-export of the per-kind layout: every slot is declared under ./slots/
 * (one file per kind) and re-exported here for the files that import `./slots`.
 * New declarations never land in this file: see ../README.md for where a kind
 * goes and for the vocabulary rule its types follow.
 */
export * from "./slots/index";
