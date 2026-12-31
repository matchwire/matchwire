import { getExtensionBundle, notificationChannelBundleSlot } from "@matchwire/edition";
import { type NotificationChannel, notificationChannelSchema } from "@matchwire/schema";
import { emailChannel } from "./email-channel";
import { inAppChannel } from "./notifications";
import { personWebhookChannel } from "./person-webhook-channel";
import { pushChannel } from "./push-channel";
import { smsChannel } from "./sms-channel";

/**
 * The channel set every notification fire point delivers to by default: the core channels,
 * then the ones a loaded EE module registered
 * for `notificationChannelBundleSlot`, in the module's order. A fire point
 * spells its default as `channels = defaultChannels()`, so the list is read
 * when the publish happens — after the edition booted — and never while the
 * modules are still being evaluated.
 *
 * That timing is why the core list is built on the first call rather than at
 * the top of this file. A top-level array here would be read while a cycle
 * through `./notifications` is half-initialized (this file imports
 * `inAppChannel` from it, and `./notifications` reaches the fire points that
 * import this file), holding `undefined` where a channel belongs — the shape
 * `person-token.ts` and `candidate-suggestions.ts` describe. Built lazily,
 * the list is read when every module has finished evaluating.
 */

/** The names the vocabulary lists: the only names a channel, core or added, may carry. */
const CHANNEL_NAMES: ReadonlySet<string> = new Set(notificationChannelSchema.options);

let core: readonly NotificationChannel[] | undefined;

/**
 * The core channels, in delivery order: `in_app` (the row is the inbox
 * item), `email`, `push` (participation-gated candidate mail and Web
 * Push — unconfigured self-hosts and opted-out kinds answer `false` before
 * any row exists), `person_webhook` (participation-gated POST to the
 * recipient person's own endpoints), and `sms` (participation-gated same-day
 * reminder text — the narrowest gate of all). The job's `webhook`
 * channel is the EE module's, the one name of the vocabulary no core channel
 * takes. One frozen array per process, built on the first call.
 */
export function coreChannels(): readonly NotificationChannel[] {
  core ??= Object.freeze([
    inAppChannel,
    emailChannel,
    pushChannel,
    personWebhookChannel,
    smsChannel,
  ]);
  return core;
}

function refuseChannelBundle(detail: string): never {
  throw new Error(
    `Notification channel slot "${notificationChannelBundleSlot.id}" ${detail} The bundle is ` +
      "refused whole: fix the EE module's registration.",
  );
}

/**
 * Check the whole bundle before any of it is used: an entry that is not an
 * object with a string name, a name the vocabulary does not list, a name a
 * core channel takes, a name the bundle carries twice, a `deliver` that is not
 * a function, or a `participates` that is neither a function nor left out.
 * These and nothing else. Composing without this would let a module's entry
 * write delivery rows under a name the column's check refuses, or shadow a
 * core channel's rows under its own name; `publishNotification` calls the
 * two methods as given, so an entry whose `deliver` is not a function fails
 * every publish that reaches it.
 */
function assertChannelEntries(
  core: readonly NotificationChannel[],
  bundle: readonly unknown[],
): asserts bundle is readonly NotificationChannel[] {
  const coreNames = new Set<string>(core.map((channel) => channel.name));
  const seen = new Set<string>();
  // `entries()` visits holes too; `forEach` would skip a sparse slot unchecked.
  for (const [index, item] of bundle.entries()) {
    const entry =
      typeof item === "object" && item !== null && !Array.isArray(item)
        ? (item as { name?: unknown; participates?: unknown; deliver?: unknown })
        : {};
    const name = entry.name;
    if (typeof name !== "string" || !CHANNEL_NAMES.has(name)) {
      refuseChannelBundle(
        `carries an entry (item ${index}) whose name is not one the vocabulary lists — \`name\` ` +
          `is one of ${[...CHANNEL_NAMES].map((value) => `"${value}"`).join(", ")}.`,
      );
    }
    if (coreNames.has(name)) {
      refuseChannelBundle(
        `registers "${name}" (item ${index}), a name a core channel takes — a channel name ` +
          "belongs to exactly one channel.",
      );
    }
    if (seen.has(name)) {
      refuseChannelBundle(
        `registers "${name}" twice (item ${index}) — a channel name belongs to exactly one channel.`,
      );
    }
    if (typeof entry.deliver !== "function") {
      refuseChannelBundle(
        `carries "${name}" (item ${index}) without a deliver function — \`deliver\` dispatches ` +
          "one committed delivery row.",
      );
    }
    if (entry.participates !== undefined && typeof entry.participates !== "function") {
      refuseChannelBundle(
        `carries "${name}" (item ${index}) whose participates is neither a function nor left ` +
          "out — `participates` answers whether the channel takes an event.",
      );
    }
    seen.add(name);
  }
}

/**
 * The core channels followed by a bundle's entries, after the bundle is
 * checked whole ({@link assertChannelEntries}). An empty bundle answers
 * `core` itself — the same array, so a reader can tell "nothing added" by
 * identity — and a non-empty one a new frozen array. Pure: the one function
 * the unit test drives without an edition.
 */
export function composeChannels(
  core: readonly NotificationChannel[],
  bundle: readonly unknown[],
): readonly NotificationChannel[] {
  assertChannelEntries(core, bundle);
  if (bundle.length === 0) return core;
  return Object.freeze([...core, ...bundle]);
}

/**
 * The default channel set of every notification fire point: the core
 * channels ({@link coreChannels}), then the channels a loaded EE module
 * added, in its order. Read on each call, so it reflects the edition that
 * booted; hard-errors before `loadEdition()` completed, like every other
 * edition read, and refuses a bundle whole on an entry it cannot take. The
 * backend's `bootEdition()` calls this once after the installs, so a refused
 * bundle stops the server and the worker at boot rather than at the first
 * publish. Passing an explicit channel list remains the test/ops seam.
 */
export function defaultChannels(): readonly NotificationChannel[] {
  return composeChannels(coreChannels(), getExtensionBundle(notificationChannelBundleSlot));
}
