import { declareExtensionSlot, type ExtensionBundleSlot } from "./slot";

/**
 * One notification kind an EE module adds beside the core ones. Plain data,
 * spelled with strings: the vocabulary and the checks live in
 * `@matchwire/schema`, which this package does not depend on, and the boot
 * that loaded the module hands the bundle to that package's
 * `installNotificationKinds`. A bundle with one entry it refuses stops the
 * boot, and the error names the entry.
 *
 * An added kind is always addressed to the organization's staff, is never
 * about a person and passes no disclosure gate. An entry has no field that
 * says otherwise, so nothing a module adds reaches a candidate.
 */
export interface NotificationKindContribution {
  /** The kind's name: lowercase letters, digits and `_`, starting with a letter. Never a core kind's name. */
  readonly kind: string;
  /** What the receiving staff member must now do: one of the core work classes. */
  readonly workClass: string;
  /**
   * What the kind is about: a core subject kind other than `person`, or a
   * subject kind of the module's own, named like a kind. An event about a
   * subject kind of the module's own belongs to no job.
   */
  readonly subjectKind: string;
  /** One English sentence for the machine-readable contracts. */
  readonly description: string;
  /** The same for a subject kind of the module's own: required with one, refused with a core one. */
  readonly subjectDescription?: string;
  /** The kind's name for a person to read, keyed by locale: every language the product speaks, and no other. */
  readonly displayName: Readonly<Record<string, string>>;
}

/**
 * The notification kinds a loaded EE module adds. Unregistered or empty
 * (community, or a module that adds none): the process has the core kinds
 * only. The reader is the boot itself, in each process that loads the
 * edition, right after the load — the vocabulary is fixed from its first
 * read on, so nothing later can add to it.
 */
export const notificationKindBundleSlot: ExtensionBundleSlot<NotificationKindContribution> =
  declareExtensionSlot("notification-kinds");
