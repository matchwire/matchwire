import { isFilled, isRecord } from "./api-scope";
import { SUPPORTED_LOCALES, type SupportedLocale } from "./locale";

/**
 * How a notification kind that a loaded module adds goes out by email and push.
 * An entry without it is kept in the log only. This file holds the shape and
 * its checks; ./notification.ts takes the entries in.
 */

/** One text in every language the product speaks. */
type EveryLocale<Value> = Readonly<Record<SupportedLocale, Value>>;

/** One line of settings that a module adds below the core lines. */
export interface AddedNotificationSettingsRow {
  /** The stored key: named like a kind, never a core kind's name. */
  readonly key: string;
  /** What the settings screen calls the line. */
  readonly label: EveryLocale<string>;
}

export interface NotificationKindSend {
  /** Email and push use the same words. Each text is plain and one line long. */
  readonly copy: EveryLocale<{ readonly subject: string; readonly body: string }>;
  /** The page the link opens: a path inside the app, starting with `/`. */
  readonly path: string;
  /** How the recipient stops it: exactly one of the two. */
  readonly control:
    | {
        /** A line in the staff notification settings. Kinds with the same key share one line. */
        readonly settingsRow: AddedNotificationSettingsRow;
        readonly askedFor?: never;
      }
    | {
        /** The recipient asked for the notice on another screen. The sentence says so and how to stop it. */
        readonly askedFor: EveryLocale<string>;
        readonly settingsRow?: never;
      };
}

const SETTINGS_KEY_FORM = /^[a-z][a-z0-9_]*$/;
const LINE_BREAK_OR_CONTROL = /[\p{Cc}\u2028\u2029]/u;

/** The path as the browser would open it on the app's own origin, or not at all. */
function isAppPath(value: unknown): value is string {
  if (typeof value !== "string" || !value.startsWith("/")) return false;
  const origin = "https://app.invalid";
  try {
    // The round trip refuses every spelling that leaves the origin or that the parser rewrites.
    return new URL(value, origin).href === origin + value;
  } catch {
    return false;
  }
}

/**
 * Check one entry's `send` and return it with its fields in a fixed order.
 * `labels` holds the settings lines of the entries before it.
 */
export function checkedNotificationKindSend(
  send: unknown,
  context: {
    workClass: string;
    isCoreKind: (name: string) => boolean;
    labels: ReadonlyMap<string, AddedNotificationSettingsRow["label"]>;
    refuse: (reason: string) => never;
  },
): NotificationKindSend {
  const { refuse } = context;
  const record = (value: unknown, name: string, fields: readonly string[]) => {
    if (!isRecord(value)) return refuse(`${name} is an object.`);
    const stray = Object.keys(value).find((field) => !fields.includes(field));
    if (stray !== undefined) return refuse(`"${stray}" is not a field of ${name}.`);
    return value;
  };
  const everyLocale = <Value>(
    value: unknown,
    name: string,
    read: (text: unknown, name: string) => Value,
  ): EveryLocale<Value> => {
    if (!isRecord(value)) return refuse(`${name} is an object keyed by locale.`);
    const stray = Object.keys(value).find(
      (locale) => !(SUPPORTED_LOCALES as readonly string[]).includes(locale),
    );
    if (stray !== undefined) {
      return refuse(`${name} has "${stray}", which is not a language the product speaks.`);
    }
    return Object.fromEntries(
      SUPPORTED_LOCALES.map((locale) => [locale, read(value[locale], `${name}.${locale}`)]),
    ) as Record<SupportedLocale, Value>;
  };
  const line = (value: unknown, name: string): string =>
    isFilled(value) && !LINE_BREAK_OR_CONTROL.test(value)
      ? value
      : refuse(`${name} is one line of text, not empty.`);

  const { copy, path, control } = record(send, "send", ["copy", "path", "control"]);
  const checkedCopy = everyLocale(copy, "send.copy", (value, name) => {
    const { subject, body } = record(value, name, ["subject", "body"]);
    return { subject: line(subject, `${name}.subject`), body: line(body, `${name}.body`) };
  });
  if (!isAppPath(path)) return refuse("send.path is a path inside the app, starting with /.");
  const { settingsRow, askedFor } = record(control, "send.control", ["settingsRow", "askedFor"]);
  if ((settingsRow === undefined) === (askedFor === undefined)) {
    return refuse("send.control has exactly one of settingsRow and askedFor.");
  }
  if (askedFor !== undefined) {
    return {
      copy: checkedCopy,
      path,
      control: { askedFor: everyLocale(askedFor, "send.control.askedFor", line) },
    };
  }
  if (context.workClass === "announcement") {
    return refuse(
      "an announcement goes out only to someone who asked for it, so its send.control is askedFor.",
    );
  }
  const row = record(settingsRow, "send.control.settingsRow", ["key", "label"]);
  const { key } = row;
  if (typeof key !== "string" || !SETTINGS_KEY_FORM.test(key)) {
    return refuse(
      "send.control.settingsRow.key is lowercase letters, digits and _, starting with a letter.",
    );
  }
  if (context.isCoreKind(key)) {
    return refuse(`send.control.settingsRow.key "${key}" is the name of a core kind.`);
  }
  if (key in Object.prototype) {
    return refuse("send.control.settingsRow.key is a name every object already has.");
  }
  const label = everyLocale(row.label, "send.control.settingsRow.label", line);
  const told = context.labels.get(key);
  if (told !== undefined && JSON.stringify(told) !== JSON.stringify(label)) {
    return refuse(`send.control.settingsRow "${key}" has a different label in another entry.`);
  }
  return { copy: checkedCopy, path, control: { settingsRow: { key, label } } };
}
