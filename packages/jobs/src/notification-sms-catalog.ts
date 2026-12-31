import { DEFAULT_LOCALE, type SupportedLocale } from "@matchwire/schema";
import IntlMessageFormat from "intl-messageformat";
import { notifications } from "./notification-locales";

/**
 * The reminder SMS body. `startsAt` is the ALREADY-FORMATTED display string
 * (`formatInterviewStartTime` in the recipient's locale + time zone) — the
 * caller re-reads the slot and the zone at send time (render-at-send).
 */
export function interviewReminderSms(
  startsAt: string,
  locale: SupportedLocale = DEFAULT_LOCALE,
): string {
  return String(new IntlMessageFormat(notifications[locale].sms, locale).format({ startsAt }));
}
