/** Only an explicitly configured web origin can prefix app paths. */
export function publicWebOrigin(value: string | undefined): string | undefined {
  const input = value?.trim();
  // URL accepts shorthand like "https:jobs" and repairs missing hosts and slashes.
  if (!input || !/^https?:\/\/[^/?#\\]/i.test(input) || /[\s\\]/.test(input)) {
    return undefined;
  }
  try {
    const url = new URL(input);
    return url.username || url.password ? undefined : url.origin;
  } catch {
    return undefined;
  }
}
