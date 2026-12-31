import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/client";

/**
 * Browser-side staff-realm client: ONLY the WebAuthn ceremonies
 * need client JS (navigator.credentials) — everything else stays in server
 * actions. `createAuthClient` demands an ABSOLUTE base URL, so it derives
 * from the live origin in the browser; the SSR placeholder only keeps the
 * module loadable (no ceremony ever runs server-side). The passkey plugin
 * wraps @simplewebauthn/browser.
 */
export const orgAuthClient = createAuthClient({
  baseURL:
    typeof window === "undefined"
      ? "http://localhost/api/org-auth"
      : `${window.location.origin}/api/org-auth`,
  plugins: [passkeyClient()],
});
