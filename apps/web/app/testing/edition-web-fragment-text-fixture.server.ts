import type { WebFragmentText } from "@matchwire/edition";
import type { testEeTextPoint } from "@matchwire/edition/testing";

/**
 * The function the fake fragments point at, for the text point for tests: it
 * has words for the one code `test-ee-known`, and none for any other.
 */
const text: WebFragmentText<typeof testEeTextPoint> = ({ code }) =>
  code === "test-ee-known" ? `test-ee-text-fixture: ${code}` : null;

export default text;
