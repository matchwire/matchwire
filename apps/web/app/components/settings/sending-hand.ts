/**
 * Which hand of a tab's one fetcher is sending. Every hand of the tab goes
 * out of reach for the length of a send; only the pressed one spins and keeps
 * the focus (§8), and the send's own fields say which that is.
 */
export function sendingOf(fetcher: { state: string; formData?: FormData }): {
  intent: string | null;
  id: string | null;
} {
  const sending = fetcher.state !== "idle";
  const field = (name: string) => (sending ? String(fetcher.formData?.get(name) ?? "") : null);
  return { intent: field("intent"), id: field("id") };
}
