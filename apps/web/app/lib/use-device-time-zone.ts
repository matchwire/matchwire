import { useSyncExternalStore } from "react";

const subscribe = () => () => {};
const getDeviceTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
const getServerFallback = () => "UTC";

/**
 * The device's IANA time zone, SSR-safe. The server cannot know
 * the device zone, so the server (and hydration) pass renders the neutral
 * "UTC" and React re-renders with the real device zone right after hydration
 * — `useSyncExternalStore`'s documented client-only-value pattern, which
 * actually makes the client value WIN (a bare `suppressHydrationWarning`
 * would only silence the mismatch while keeping the server markup). Callers
 * with a SAVED zone never reach this fallback.
 */
export function useDeviceTimeZone(): string {
  return useSyncExternalStore(subscribe, getDeviceTimeZone, getServerFallback);
}
