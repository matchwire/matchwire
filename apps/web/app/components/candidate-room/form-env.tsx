import { createContext, type ReactNode, useContext } from "react";
import { Form, type FormProps } from "react-router";

/**
 * How the room's writes travel. The default env is a navigation `<Form>`
 * posting to its own route (the no-JS shape). Hosts — the panel AND the
 * standalone room page — wrap the room parts in a provider carrying a
 * fetcher's Form, the room's canonical URL as the explicit `action`, and
 * the `_panel` fetcher-post marker: the action then answers `{ ok: true }`
 * instead of redirecting, the fetcher's revalidation refreshes the reads
 * in place, and `useNavigation` never moves — no scrim fuel, no scroll
 * loss.
 */
export interface RoomFormEnv {
  /** The Form every room write posts through (navigation Form or fetcher.Form). */
  Form: React.ComponentType<FormProps & React.RefAttributes<HTMLFormElement>>;
  /** Explicit action target (the panel posts to the canonical room URL). */
  action?: string;
  /** Hidden fields appended to every room form (the panel's `_panel` marker). */
  hiddenFields?: readonly { name: string; value: string }[];
  /**
   * The host's latest answer to a room write (the fetcher's data, or the
   * no-JS leg's actionData): its identity marks an arrival, and a refusal
   * that names a field (`{ error, field }`) lands under that field in the
   * part that owns it (D-216 (g), D-227). Only the host knows which fetcher
   * carried the send, so the answer rides the env beside the Form.
   */
  answer?: unknown;
  /**
   * The host exposes the pending `_action` or `null` when idle (README §8, inline
   * progress). The pressed control shows progress. Disable the others because another
   * submission on the shared fetcher would abort the first. Without JavaScript,
   * `undefined` means idle.
   */
  sending?: string | null;
}

/** The env's `sending` from a fetcher: the in-flight `_action`, `null` while idle. */
export function roomSending(fetcher: {
  state: "idle" | "loading" | "submitting";
  formData: FormData | undefined;
}): string | null {
  if (fetcher.state === "idle") return null;
  const verb = fetcher.formData?.get("_action");
  return typeof verb === "string" ? verb : "";
}

const RoomFormEnvContext = createContext<RoomFormEnv>({ Form });

export function RoomFormEnvProvider({
  value,
  children,
}: {
  value: RoomFormEnv;
  children: ReactNode;
}) {
  return <RoomFormEnvContext.Provider value={value}>{children}</RoomFormEnvContext.Provider>;
}

export function useRoomFormEnv(): RoomFormEnv {
  return useContext(RoomFormEnvContext);
}

/** The env's hidden fields, rendered inside every room form (default: none). */
export function RoomHiddenFields() {
  const { hiddenFields } = useRoomFormEnv();
  if (hiddenFields === undefined) return null;
  return (
    <>
      {hiddenFields.map((field) => (
        <input key={field.name} type="hidden" name={field.name} value={field.value} />
      ))}
    </>
  );
}
