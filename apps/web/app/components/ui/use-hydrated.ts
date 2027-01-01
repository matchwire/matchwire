import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

/** Wait for event handlers during hydration. Later mounts can accept changes immediately. */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
}
