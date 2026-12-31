import type { z } from "zod";

/**
 * What a quality CLI may say on its public job log about a read or an input that stopped it:
 * fixed words, three digits and key names. An exception's own text never passes through here.
 */
export type ReadFailure = {
  kind: "http" | "timeout" | "parse" | "transport";
  status: number | "unknown";
};

/** Only the fact of a timeout and the three digits of `gh`'s `(HTTP <status>)` are read. */
export const ghFailure = (error: unknown): ReadFailure => {
  const { code, stderr } = (typeof error === "object" && error !== null ? error : {}) as Record<
    string,
    unknown
  >;
  if (code === "ETIMEDOUT") return { kind: "timeout", status: "unknown" };
  const text =
    typeof stderr === "string" ? stderr : Buffer.isBuffer(stderr) ? stderr.toString("utf8") : "";
  const status = [...text.matchAll(/\(HTTP (\d{3})\)/g)].at(-1)?.[1];
  return status
    ? { kind: "http", status: Number(status) }
    : { kind: "transport", status: "unknown" };
};

/**
 * The key path of a schema refusal's first issue: key names only, never a value or a message.
 * A record's keys are data, so a key is printed only when it is letters and underscores, as a
 * schema's own keys are; an id, a file name or anything with a digit prints as `?`.
 */
export const shapePath = (error: z.ZodError): string => {
  const path = (error.issues[0]?.path ?? [])
    .slice(0, 8)
    .map((key) =>
      typeof key === "number" || (typeof key === "string" && /^[A-Za-z_]{1,32}$/.test(key))
        ? String(key)
        : "?",
    );
  return path.length ? path.join(".") : "root";
};
