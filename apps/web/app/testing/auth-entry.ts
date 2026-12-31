import type { authEntryPoint, WebFragmentProps } from "@matchwire/edition";
import { useEffect, useRef } from "react";
import { expect, onTestFinished, vi } from "vitest";

export const editionWebFragmentComponents: Record<string, unknown> = {};

/** Keep the module busy throughout the existing form interaction. */
export async function mountWithPreparation(mount: () => Promise<void>) {
  const prepare = vi.fn((_props: object) => new Promise<void>(() => {}));
  editionWebFragmentComponents["auth.entry"] = function Entry(
    props: WebFragmentProps<typeof authEntryPoint>,
  ) {
    const initial = useRef(props);
    useEffect(() => {
      void prepare(initial.current);
    }, []);
    return null;
  };
  onTestFinished(() => {
    Reflect.deleteProperty(editionWebFragmentComponents, "auth.entry");
  });
  await mount();
  expect(prepare.mock.calls).toEqual([[{}]]);
}
