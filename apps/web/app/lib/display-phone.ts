/** `+81 9012345678` — the calling code split off for display (the mock's form). */
export function displayPhone(e164: string, countries: readonly { callingCode: string }[]): string {
  const code = countries
    .map((country) => country.callingCode)
    .sort((a, b) => b.length - a.length)
    .find((callingCode) => e164.startsWith(`+${callingCode}`));
  return code === undefined ? e164 : `+${code} ${e164.slice(code.length + 1)}`;
}
