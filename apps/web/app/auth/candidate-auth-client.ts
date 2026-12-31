import { passkeyClient } from "@better-auth/passkey/client";
import { createAuthClient } from "better-auth/client";

/**
 * Browser-side candidate-realm client: ONLY the WebAuthn
 * ceremonies need client JS (navigator.credentials) — TOTP stays entirely
 * in server actions, the staff realm's posture (org-auth-client.ts).
 * `createAuthClient` demands an ABSOLUTE base URL, so it derives from the
 * live origin in the browser; the SSR placeholder only keeps the module
 * loadable (no ceremony ever runs server-side).
 */
export const candidateAuthClient = createAuthClient({
  baseURL:
    typeof window === "undefined"
      ? "http://localhost/api/auth"
      : `${window.location.origin}/api/auth`,
  plugins: [passkeyClient()],
});
