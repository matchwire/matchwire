import type { WebFragmentLoad } from "@matchwire/edition";
import type { testEeLoadedFragmentPoint } from "@matchwire/edition/testing";

/**
 * The `load` the fake fragments point at, for the test point that loads: the
 * count is the seed plus one, and a negative seed has nothing to render.
 */
const load: WebFragmentLoad<typeof testEeLoadedFragmentPoint> = ({ seed }) => {
  if (Number.isNaN(seed)) throw new Error("test-ee-load-fixture: the seed is not a number");
  return seed < 0 ? null : { count: seed + 1 };
};

export default load;
