// What counts as a time zone: an IANA name (a city or region), never a bare UTC offset. It has no imports so that both the
// environment parsing (lib/platform/config.ts) and the owner's time functions (time.ts) can use it without a cycle.

/** A zone name written in one case, with each word's capital back ("asia/dubai"), and UTC and GMT in capitals as IANA writes them. */
const capitalised = (name: string): string =>
  name
    .toLowerCase()
    .split("/")
    .map((part) => (/^(?:utc|gmt)(?:[+-]\d{1,2})?$/.test(part) ? part.toUpperCase() : part.replace(/(^|[_-])([a-z])/g, (_, edge: string, c: string) => edge + c.toUpperCase())))
    .join("/");

/**
 * `Etc/GMT+4`, `Etc/GMT-5`: IANA names for a fixed offset, with the sign the reverse of what people expect (`Etc/GMT-4` is four hours
 * AHEAD of UTC, as POSIX has it). Someone who types `Etc/GMT+4` for Dubai gets a zone eight hours out, and neither follows daylight saving,
 * so they are refused like any other offset.
 */
export const isEtcOffsetZone = (text: string): boolean => /^Etc\/GMT[+-]\d{1,2}$/i.test(text.trim());

/** What the owner is told when they give an `Etc/GMT` zone: why, and what to give instead. */
export const ETC_OFFSET_MESSAGE = "Etc/GMT zones are not accepted: their sign is the reverse of what you would expect (Etc/GMT-4 is four hours ahead of UTC) and they ignore daylight saving. Use the city you are in, such as Asia/Dubai or Europe/London.";

/**
 * The IANA zone a text names, with its capitals put right ("asia/dubai" is "Asia/Dubai"), or null. A bare UTC offset
 * ("+04:00", "GMT+4") is not a zone: it does not follow daylight saving, so it is refused, and so is an `Etc/GMT+N` or `Etc/GMT-N` name
 * (see `isEtcOffsetZone`). Checked with Intl, the same thing every function that reads a zone uses.
 */
export function canonicalZone(text: string): string | null {
  const name = text.trim();
  if (!/^[A-Za-z][A-Za-z0-9_+-]*(?:\/[A-Za-z0-9_+-]+)*$/.test(name)) return null;
  if (isEtcOffsetZone(name)) return null;
  // A region/city name, or UTC or GMT by themselves.
  if (!name.includes("/") && !/^(?:utc|gmt)$/i.test(name)) return null;
  try {
    const resolved = new Intl.DateTimeFormat("en-US", { timeZone: name }).resolvedOptions().timeZone;
    // Intl reads a name in any case and may report an older name for a zone that was renamed (Asia/Kolkata is Asia/Calcutta to
    // ICU): the owner's own name for it is kept, with its capitals put right when it came in one case.
    if (resolved.toLowerCase() === name.toLowerCase()) return resolved;
    return name === name.toLowerCase() || name === name.toUpperCase() ? capitalised(name) : name;
  } catch {
    return null;
  }
}

export const isIanaZone = (text: string): boolean => canonicalZone(text) !== null;
