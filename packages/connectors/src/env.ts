import type { CalendarConnectorProvider, ImportConnectorProvider } from "@matchwire/schema";

/**
 * Every provider a connector axis holds credentials for: the org-scoped
 * import pickers (ADR-0148) plus the person-scoped calendar connections
 * (ADR-0169). The union is the env map's key space only — the two axes never
 * share tables, chokes, or UI lanes.
 */
export type ConnectorProvider = ImportConnectorProvider | CalendarConnectorProvider;

/**
 * The env pairs that gate each provider (ADR-0148/0169). These are the
 * product's OWN OAuth clients for outbound connections — separate
 * registrations from the candidate realm's `MW_OAUTH_*` sign-in clients,
 * with read-only scopes (the calendar client: free/busy only). Unset ⇒ the
 * provider stays dark everywhere (no lane, no connect).
 */
const CONNECTOR_ENV = {
  google_drive: ["MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_ID", "MW_CONNECTOR_GOOGLE_DRIVE_CLIENT_SECRET"],
  notion: ["MW_CONNECTOR_NOTION_CLIENT_ID", "MW_CONNECTOR_NOTION_CLIENT_SECRET"],
  google_calendar: [
    "MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_ID",
    "MW_CONNECTOR_GOOGLE_CALENDAR_CLIENT_SECRET",
  ],
} as const satisfies Record<ConnectorProvider, readonly [string, string]>;

/**
 * Whether the provider's OAuth client is configured in this environment.
 * Never throws — callers use it to HIDE the feature (the `isStorageConfigured`
 * degrade family), not to fail it.
 */
export function isConnectorConfigured(provider: ConnectorProvider): boolean {
  return CONNECTOR_ENV[provider].every((name) => {
    const value = process.env[name];
    return value !== undefined && value !== "";
  });
}

export interface ConnectorCredentials {
  clientId: string;
  clientSecret: string;
}

/** The paired throwing accessor: misconfiguration fails loudly at the use site. */
export function getConnectorCredentials(provider: ConnectorProvider): ConnectorCredentials {
  const [idName, secretName] = CONNECTOR_ENV[provider];
  return { clientId: env(idName), clientSecret: env(secretName) };
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} must be set`);
  return value;
}
