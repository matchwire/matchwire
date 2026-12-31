/**
 * Destination-country allowlist for the SMS tap (ADR-0213): the list is
 * configured as ISO 3166-1 alpha-2 codes and resolved against a static
 * ISO → E.164 country calling code table (no dependency), then matched as a
 * prefix of the E.164 destination. Shared calling codes (+1 NANP, +7, +44,
 * +61, …) deliberately open per calling plan, not per member territory — with
 * the default `JP` only the `+81` check ever bites. Number validity itself
 * (existence, carrier) is not this layer's job.
 */

export const SMS_ALLOWED_COUNTRIES_ENV = "MW_SMS_ALLOWED_COUNTRIES";
const SMS_ALLOWED_COUNTRIES_DEFAULT = "JP";

/**
 * E.164 calling-code assignments as one `<alpha2><calling code>` token per
 * territory. Two deliberate exceptions: VA rides Italy's +39 (operational
 * reality; ITU assigns +379), and XK — Kosovo's user-assigned alpha-2, not
 * an ISO 3166-1 code — carries its ITU-assigned +383. Packed
 * because ~240 Record lines would spend a third of a review layer on a
 * mechanical table. Territories without a usable assignment (AQ, BV, …) are
 * absent, and absent = unknown: the resolver fails loudly rather than guess.
 */
const PACKED_E164_ASSIGNMENTS =
  "AD376 AE971 AF93 AG1 AI1 AL355 AM374 AO244 AR54 AS1 AT43 AU61 AW297 AX358 AZ994 " +
  "BA387 BB1 BD880 BE32 BF226 BG359 BH973 BI257 BJ229 BL590 BM1 BN673 BO591 BQ599 BR55 " +
  "BS1 BT975 BW267 BY375 BZ501 CA1 CC61 CD243 CF236 CG242 CH41 CI225 CK682 CL56 CM237 " +
  "CN86 CO57 CR506 CU53 CV238 CW599 CX61 CY357 CZ420 DE49 DJ253 DK45 DM1 DO1 DZ213 " +
  "EC593 EE372 EG20 EH212 ER291 ES34 ET251 FI358 FJ679 FK500 FM691 FO298 FR33 GA241 " +
  "GB44 GD1 GE995 GF594 GG44 GH233 GI350 GL299 GM220 GN224 GP590 GQ240 GR30 GT502 GU1 " +
  "GW245 GY592 HK852 HN504 HR385 HT509 HU36 ID62 IE353 IL972 IM44 IN91 IO246 IQ964 " +
  "IR98 IS354 IT39 JE44 JM1 JO962 JP81 KE254 KG996 KH855 KI686 KM269 KN1 KP850 KR82 " +
  "KW965 KY1 KZ7 LA856 LB961 LC1 LI423 LK94 LR231 LS266 LT370 LU352 LV371 LY218 MA212 " +
  "MC377 MD373 ME382 MF590 MG261 MH692 MK389 ML223 MM95 MN976 MO853 MP1 MQ596 MR222 " +
  "MS1 MT356 MU230 MV960 MW265 MX52 MY60 MZ258 NA264 NC687 NE227 NF672 NG234 NI505 " +
  "NL31 NO47 NP977 NR674 NU683 NZ64 OM968 PA507 PE51 PF689 PG675 PH63 PK92 PL48 PM508 " +
  "PN64 PR1 PS970 PT351 PW680 PY595 QA974 RE262 RO40 RS381 RU7 RW250 SA966 SB677 " +
  "SC248 SD249 SE46 SG65 SH290 SI386 SJ47 SK421 SL232 SM378 SN221 SO252 SR597 SS211 " +
  "ST239 SV503 SX1 SY963 SZ268 TC1 TD235 TG228 TH66 TJ992 TK690 TL670 TM993 TN216 " +
  "TO676 TR90 TT1 TV688 TW886 TZ255 UA380 UG256 US1 UY598 UZ998 VA39 VC1 VE58 VG1 " +
  "VI1 VN84 VU678 WF681 WS685 XK383 YE967 YT262 ZA27 ZM260 ZW263";

function parseAssignments(packed: string): ReadonlyMap<string, string> {
  const table = new Map<string, string>();
  for (const token of packed.split(" ")) {
    const alpha2 = token.slice(0, 2);
    const callingCode = token.slice(2);
    if (!/^[A-Z]{2}$/.test(alpha2) || !/^[1-9]\d{0,2}$/.test(callingCode)) {
      throw new Error(`malformed E.164 assignment token: ${JSON.stringify(token)}`);
    }
    if (table.has(alpha2)) {
      throw new Error(`duplicate E.164 assignment for ${alpha2}`);
    }
    table.set(alpha2, callingCode);
  }
  return table;
}

/** ISO 3166-1 alpha-2 → E.164 country calling code (digits, no `+`). */
export const COUNTRY_CALLING_CODES: ReadonlyMap<string, string> =
  parseAssignments(PACKED_E164_ASSIGNMENTS);

const ALPHA2_PATTERN = /^[A-Z]{2}$/;

/**
 * Parse the allowlist env value into alpha-2 (label/flag) plus E.164 calling
 * code (value), so a country-code select derives its options from the same
 * source the tap refuses by: a destination that cannot be sent to is never
 * offered. Unset or blank = the default (`JP`). An entry that is not an
 * UPPERCASE alpha-2 code (an empty one included), or has no E.164 assignment
 * in the table, is a configuration error and throws — never a silent
 * allow-all or deny-all.
 */
export function resolveAllowedCountries(
  raw: string | undefined,
): readonly { alpha2: string; callingCode: string }[] {
  const value = raw === undefined || raw.trim() === "" ? SMS_ALLOWED_COUNTRIES_DEFAULT : raw;
  return value.split(",").map((entry) => {
    const alpha2 = entry.trim();
    if (!ALPHA2_PATTERN.test(alpha2)) {
      throw new Error(
        `${SMS_ALLOWED_COUNTRIES_ENV} entries must be ISO 3166-1 alpha-2 codes, got ${JSON.stringify(entry)}`,
      );
    }
    const callingCode = COUNTRY_CALLING_CODES.get(alpha2);
    if (callingCode === undefined) {
      throw new Error(
        `${SMS_ALLOWED_COUNTRIES_ENV} contains a country with no E.164 assignment: ${JSON.stringify(alpha2)}`,
      );
    }
    return { alpha2, callingCode };
  });
}

/** The calling-code prefixes of {@link resolveAllowedCountries}, which checks the list. */
export function resolveAllowedCallingCodes(raw: string | undefined): readonly string[] {
  return resolveAllowedCountries(raw).map(({ callingCode }) => callingCode);
}

/** Prefix-match an E.164 destination against resolved calling-code prefixes. */
export function isDestinationAllowed(to: string, allowedCallingCodes: readonly string[]): boolean {
  return allowedCallingCodes.some((code) => to.startsWith(`+${code}`));
}
