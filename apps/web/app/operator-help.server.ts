import type { SupportedLocale } from "./i18n/config";
import { OFFICIAL_APP_ORIGIN, OFFICIAL_ORGANIZATION } from "./official-entity";

type Role = "candidate" | "employer";

export function webUrl(value: string | undefined): URL | null {
  const raw = value?.trim();
  if (!raw || !/^https?:\/\/[^/\\?#]/i.test(raw) || /[\s\\]/.test(raw)) return null;
  const url = URL.parse(raw);
  return url && !url.username && !url.password ? url : null;
}

const officialDomain = new URL(OFFICIAL_ORGANIZATION.url).hostname;

function independentUrl(value: string | undefined) {
  const url = webUrl(value);
  const host = url?.hostname.replace(/\.+$/, "");
  if (host === officialDomain || host?.endsWith(`.${officialDomain}`)) return null;
  return url?.href ?? null;
}

export function operatorHelp(origin: string, locale: SupportedLocale) {
  const prefix = locale === "en" ? "" : `/${locale}`;
  const official = origin === OFFICIAL_APP_ORIGIN;
  const base = `${OFFICIAL_ORGANIZATION.url}${prefix.toLowerCase()}/help`;

  function links(role?: Role) {
    return official
      ? {
          help: role ? `${base}?role=${role}` : base,
          support: `${base}/recovery${role ? `#${role}` : ""}`,
        }
      : {
          help: independentUrl(process.env.MW_PUBLIC_HELP_URL),
          support: independentUrl(process.env.MW_PUBLIC_SUPPORT_URL),
        };
  }

  function guides(role: Role) {
    const override = process.env.MW_PUBLIC_AI_HELP_URL?.trim();
    const directory = independentUrl(process.env.MW_PUBLIC_DOCS_URL);
    function guide(client: string) {
      if (official) return `${base}/ai#${role}`;
      if (override) return independentUrl(override);
      if (!directory || /[?#]/.test(directory)) return null;
      const page = role === "employer" ? "org" : client;
      return `${directory.replace(/\/$/, "")}${prefix}/docs/connect/${page}`;
    }
    return { claude: guide("claude"), codex: guide("codex") };
  }

  return { links, guides };
}
