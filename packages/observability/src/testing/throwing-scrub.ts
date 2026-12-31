/**
 * The preamble a wire test passes to a probe child as `--import`, before the
 * init under test: registers `./throwing-scrub-hooks.ts`, which swaps the
 * built scrubber for one that throws on a marked input. Its path is
 * `THROWING_SCRUB_PREAMBLE` on the `@matchwire/observability/testing` subpath.
 */
import { register } from "node:module";

register("./throwing-scrub-hooks.js", import.meta.url);
