type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

type MailpitSummary = {
  id: string;
  subject: string;
  recipients: string[];
};

export interface MailpitSmokeEvidence {
  messageId: string;
  recipient: string;
  subject: string;
  text: string;
  confirmationUrl: string;
}

export interface MailpitSmokeOptions {
  email: string;
  expectedSubject: string;
  expectedWebOrigin: string;
  smtpUrl: string;
  uiUrl: string;
  signUp: (email: string) => Promise<void>;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  attempts?: number;
  intervalMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}

function stringProperty(value: unknown, ...keys: string[]): string {
  const record = asRecord(value);
  if (record === undefined) return "";
  for (const key of keys) {
    if (typeof record[key] === "string") return record[key];
  }
  return "";
}

function addresses(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((entry) => stringProperty(entry, "Address", "address"))
    .filter((address) => address !== "");
}

function summaries(value: unknown): MailpitSummary[] {
  const messages = asRecord(value)?.messages;
  if (!Array.isArray(messages)) throw new Error("Mailpit messages response has no messages array");
  return messages.map((message) => {
    const record = asRecord(message);
    return {
      id: stringProperty(message, "ID", "id"),
      subject: stringProperty(message, "Subject", "subject"),
      recipients: addresses(record?.To ?? record?.to),
    };
  });
}

async function responseJson(response: Response, endpoint: string): Promise<unknown> {
  if (!response.ok) throw new Error(`${endpoint} answered HTTP ${response.status}`);
  try {
    return await response.json();
  } catch (error) {
    throw new Error(`${endpoint} did not return JSON`, { cause: error });
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Run the operator smoke through injectable signup and HTTP seams. The live
 * integration binds signup to a real database and SMTP; unit tests replace
 * both seams so polling, selection, and diagnostics stay in ordinary CI.
 */
export async function runMailpitSmoke(options: MailpitSmokeOptions): Promise<MailpitSmokeEvidence> {
  const fetcher = options.fetch ?? globalThis.fetch;
  const sleep = options.sleep ?? defaultSleep;
  const attempts = options.attempts ?? 30;
  const intervalMs = options.intervalMs ?? 500;
  const uiUrl = options.uiUrl.replace(/\/$/, "");
  let stage = "Mailpit readiness";

  try {
    const ready = await fetcher(`${uiUrl}/readyz`);
    if (!ready.ok) throw new Error(`readyz answered HTTP ${ready.status}`);

    stage = "candidate signup";
    await options.signUp(options.email);

    stage = "Mailpit message polling";
    for (let attempt = 1; attempt <= attempts; attempt += 1) {
      const list = summaries(
        await responseJson(await fetcher(`${uiUrl}/api/v1/messages`), "Mailpit messages API"),
      );
      const message = list.find((candidate) =>
        candidate.recipients.some(
          (recipient) => recipient.toLowerCase() === options.email.toLowerCase(),
        ),
      );
      if (message === undefined) {
        if (attempt < attempts) await sleep(intervalMs);
        continue;
      }
      if (message.id === "") throw new Error("matching Mailpit message has no ID");

      stage = "Mailpit message detail";
      const detail = await responseJson(
        await fetcher(`${uiUrl}/api/v1/message/${encodeURIComponent(message.id)}`),
        "Mailpit message detail API",
      );
      const text = stringProperty(detail, "Text", "text");
      if (message.subject !== options.expectedSubject) {
        throw new Error(
          `unexpected subject ${JSON.stringify(message.subject)}; expected ${JSON.stringify(options.expectedSubject)}`,
        );
      }
      if (text === "") throw new Error("matching Mailpit message has no text body");

      const candidateUrls = text.match(/https?:\/\/[^\s<>"']+/g) ?? [];
      const confirmationUrl = candidateUrls.find((candidate) => {
        try {
          const parsed = new URL(candidate);
          return (
            parsed.origin === options.expectedWebOrigin && parsed.pathname.includes("/verify-email")
          );
        } catch {
          return false;
        }
      });
      if (confirmationUrl === undefined) {
        throw new Error(`text body has no /verify-email URL on ${options.expectedWebOrigin}`);
      }

      return {
        messageId: message.id,
        recipient: options.email,
        subject: message.subject,
        text,
        confirmationUrl,
      };
    }
    throw new Error(`no message for ${options.email} after ${attempts} attempts`);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Mailpit smoke failed at ${stage}; SMTP=${options.smtpUrl}; UI=${uiUrl}; recipient=${options.email}: ${detail}`,
      { cause: error },
    );
  }
}
