import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { QualityDelivery } from "./quality-delivery-tasks";
import { failureReason } from "./quality-resources";

const LOOPBACK_HOST = "127.0.0.1";
const UNREACHABLE_PROVIDER_BASE_URL = "http://127.0.0.1:1";

/** Normalize the repository's two explicit loopback spellings without resolving arbitrary hosts. */
export function qualityDatabaseUrl(databaseUrl: string) {
  const database = new URL(databaseUrl);
  if (database.hostname === "localhost") database.hostname = LOOPBACK_HOST;
  if (database.hostname !== LOOPBACK_HOST) throw new Error("local database required");
  return database;
}

/**
 * Every product process receives explicit configuration, never the agent's environment.
 * A delivery world's processes also share one delivery configuration: its own mail sink,
 * a synthetic sender, and the SMS driver that only logs.
 */
export function qualityProductEnv(databaseUrl: string, delivery?: QualityDelivery) {
  const database = qualityDatabaseUrl(databaseUrl);
  if (!database.pathname.startsWith("/mw_test_"))
    throw new Error("quality server requires an owned local clone");
  return {
    PATH: process.env.PATH ?? "",
    NODE_ENV: "test",
    DATABASE_URL: database.toString(),
    MW_AUTH_SECRET_CANDIDATE: "quality-candidate-auth-secret",
    MW_AUTH_SECRET_STAFF: "quality-staff-auth-secret",
    OPENAI_BASE_URL: UNREACHABLE_PROVIDER_BASE_URL,
    ANTHROPIC_BASE_URL: UNREACHABLE_PROVIDER_BASE_URL,
    // A replay sends in seconds what a model's scene sent in minutes, all of it from one address.
    MW_API_RATE_LIMIT: "100000",
    ...(delivery
      ? {
          MW_SMTP_URL: `smtp://${LOOPBACK_HOST}:${delivery.mailPort}`,
          MW_SMTP_FROM: "Matchwire Quality <quality@example.invalid>",
          MW_SMS_PROVIDER: "log",
          // The fixture's contact number is one reserved for fiction, under this country.
          MW_SMS_ALLOWED_COUNTRIES: "US",
        }
      : {}),
  };
}

/** The arguments that run `entry`, a source file beside this one, as a product process of a world. */
export function qualityProductArgs(entry: string) {
  const file = (name: string) => fileURLToPath(new URL(name, import.meta.url));
  return [
    "--import",
    file("./quality-source.ts"),
    "--import",
    file("./quality-network.ts"),
    file(entry),
  ];
}

/** Settle the owned process group before its database is force-dropped. */
export async function stopQualityProcess(child: ChildProcess, group = true) {
  if (!child.pid) return;
  const pid = child.pid;
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  if (!group && alreadyExited) return;
  const exited = alreadyExited
    ? Promise.resolve()
    : new Promise<void>((resolve) => child.once("exit", () => resolve()));
  const kill = (signal: NodeJS.Signals) => {
    try {
      process.kill(group ? -pid : pid, signal);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ESRCH") return;
      // On macOS the interrupt can leave a zombie before Node emits exit.
      // A second SIGTERM to its group can then fail with EPERM. We still
      // require the leader's exit and proof that the group is gone.
      if (signal === "SIGTERM" && group && child.killed && code === "EPERM") return;
      throw error;
    }
  };
  if (!alreadyExited) {
    kill("SIGTERM");
    let hardDeadline: ReturnType<typeof setTimeout> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const failed = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        try {
          kill("SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EPERM") return reject(error);
        }
        hardDeadline = setTimeout(() => reject(new Error("quality process did not exit")), 3000);
      }, 3000);
    });
    try {
      await Promise.race([exited, failed]);
    } finally {
      clearTimeout(timer);
      clearTimeout(hardDeadline);
    }
  }
  if (!group) return;
  await stopQualityProcessGroup(pid);
}

/** A public browser launcher can own a detached group outside the worker's group. */
export async function stopQualityProcessGroup(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error("invalid owned process group");
  // The group leader can exit before a stopped descendant. Its group remains
  // ours; kill and reap that remainder before the caller drops the database.
  try {
    process.kill(-pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    // A signal error is not success: the bounded existence check below must
    // still prove ESRCH, including when the leader was already reaped.
  }
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    }
    if (Date.now() >= deadline) throw new Error("quality process group did not exit");
    await new Promise<void>((resolve) => setTimeout(resolve, 20));
  }
}

/** How a child ended, for the `cause` of a failed start: its exit code and signal, nothing it wrote. */
export function childEnding(code: number | null, signal: NodeJS.Signals | null) {
  return `exited with code ${code} and signal ${signal}`;
}

export function startQualityBackend(
  databaseUrl: string,
  signal: AbortSignal,
  detached = true,
  delivery?: QualityDelivery,
) {
  const child = spawn(process.execPath, qualityProductArgs("./quality-backend.ts"), {
    env: qualityProductEnv(databaseUrl, delivery),
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    detached,
  });
  // Register immediately; readiness failure must never lose the child handle.
  const ready = new Promise<string>((resolve, reject) => {
    const abort = () => reject(new Error("quality backend deadline"));
    const failed = (ending: string) =>
      reject(new Error("quality backend unavailable", { cause: new Error(ending) }));
    const exit = (code: number | null, by: NodeJS.Signals | null) => failed(childEnding(code, by));
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", (error) => failed(`spawn error: ${failureReason(error)}`));
    child.once("exit", exit);
    child.once("message", (message) => {
      if (signal.aborted) return abort();
      if (
        !message ||
        typeof message !== "object" ||
        !("port" in message) ||
        typeof message.port !== "number" ||
        !Number.isInteger(message.port)
      )
        return failed("ready message out of shape");
      signal.removeEventListener("abort", abort);
      child.removeListener("exit", exit);
      resolve(`http://127.0.0.1:${message.port}`);
    });
    if (signal.aborted) abort();
  });
  return { child, ready };
}
