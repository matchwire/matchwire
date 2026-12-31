import { expect, type Page } from "@playwright/test";

/**
 * Hydration gate. A server-rendered page is clickable long before
 * React attaches: a click on SSR markup whose handler is not wired yet is
 * swallowed silently, and the test then waits out its full timeout on an
 * effect that never happens. Every purely client-state control — the
 * `work-add` / `skills-add` / `add-section-*` buttons on `/profile`, the
 * review actions on `/profile/import` — is exposed to that window, and the
 * dev lane's cold Vite compile widens it enough to fail outright.
 *
 * `AppShell` already publishes the signal: `data-hydrated` is set from a
 * `useEffect`, so it is ABSENT in the SSR HTML and appears only once the
 * client has hydrated. Awaiting it is therefore a true hydration gate, not a
 * markup read. The shell renders the beacon unconditionally (onboarded and
 * not), so it covers `/profile` and `/profile/import` alike.
 *
 * `signIn()` waits for the shell before returning. After `page.goto()` or
 * `page.reload()`, wait again before clicking a control that needs React.
 *
 * Sign-in pages publish `data-hydrated` on `entrance-frame`. This helper
 * waits for `shell-header`, which appears only on pages with the app shell.
 */

/** The `AppShell` element carrying the `data-hydrated` beacon. */
const HYDRATION_BEACON_TESTID = "shell-header";

/** Resolve once the app shell has hydrated on the client. */
export async function expectHydrated(page: Page): Promise<void> {
  await expect(page.getByTestId(HYDRATION_BEACON_TESTID)).toHaveAttribute("data-hydrated", "true");
}
