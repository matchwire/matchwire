/**
 * The availability grid's repeat expansion lives in `@matchwire/schema`, so the db's
 * conversion of a candidate's written time bands
 * unfolds through the SAME function as the grid's weekly repeat. This module
 * is the web tier's door to it — a re-export, nothing more.
 */
export {
  AVAILABILITY_DATE_PATTERN,
  AVAILABILITY_TIME_PATTERN,
  expandOccurrenceDates,
  parsePostedWeekdays,
} from "@matchwire/schema";
