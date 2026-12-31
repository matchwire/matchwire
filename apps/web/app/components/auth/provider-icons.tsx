import type { CandidateSocialProvider } from "../../auth/candidate-actions.server";

/**
 * Inline brand marks for the OAuth buttons so a visitor can see at a glance
 * which service each login uses. Geometry approximates each provider's
 * official mark; sizes and button composition follow each provider's brand
 * guidelines at the review level (the marks are never recolored).
 */
function GoogleIcon() {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true" className="size-5">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

function FacebookIcon() {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true" className="size-5">
      <circle cx="24" cy="24" r="24" fill="#1877F2" />
      <path
        fill="#fff"
        d="M26.5 25.7h4.6l.7-5.5h-5.3v-3.5c0-1.6.6-2.7 2.8-2.7h2.7V9.1c-.5-.1-2.2-.2-4.1-.2-4 0-6.8 2.5-6.8 7v4.3h-4.5v5.5h4.5V40a24 24 0 0 0 5.4 0V25.7z"
      />
    </svg>
  );
}

function LinkedInIcon() {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true" className="size-5">
      <rect width="48" height="48" rx="6" fill="#0A66C2" />
      <path
        fill="#fff"
        d="M14.6 19.6h5.1V36h-5.1zM17.1 11.9a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM22.9 19.6h4.9v2.2h.1c.7-1.3 2.4-2.7 4.9-2.7 5.2 0 6.2 3.4 6.2 7.9V36h-5.1v-8c0-1.9 0-4.4-2.7-4.4s-3.1 2.1-3.1 4.3V36h-5.2z"
      />
    </svg>
  );
}

export const PROVIDER_ICONS: Record<CandidateSocialProvider, () => React.JSX.Element> = {
  google: GoogleIcon,
  facebook: FacebookIcon,
  linkedin: LinkedInIcon,
};
