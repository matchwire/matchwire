import { type ChildProcess, spawn, type SpawnOptionsWithoutStdio } from "node:child_process";

/**
 * How long a wait on a started server may hear nothing. A test that waits on
 * a server it started waits through one of the two limits here, so a server
 * that never answers ends the test with what was waited for instead of
 * holding the gate: `answerWithin` for an answer, `listeningOrigin` for the
 * line. The lane's own `--test-timeout` (package.json) ends any other wait,
 * and names the test only.
 *
 * Thirty seconds of silence on one request: a healthy answer takes
 * milliseconds and the slowest measured, the first page render, under half a
 * second, on a machine busy enough to stretch a file to four minutes. The
 * line is given the two minutes `listen-failure.test.mts` gives a server to
 * end; a healthy start prints it in about a second.
 */
export const ANSWER_SILENCE_MS = 30_000;
export const LISTENING_MS = 120_000;

/** What a wait is put on: a socket, or a request that has one. */
type Waited = {
  setTimeout(ms: number, onTimeout: () => void): unknown;
  destroy(error?: Error): unknown;
};

// POSIX test servers own a detached group, including esbuild descendants.
// node:test can exit its worker without running after(), so exit needs a
// synchronous fallback as well as ordinary, awaited teardown.
export function spawnTestServer(
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio,
) {
  const child = spawn(command, args, {
    ...options,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let killed = false;
  let stopping: Promise<void> | undefined;
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const spawned = new Promise<void>((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  // Callers await this before readiness; attach immediately for early cleanup.
  void spawned.catch(() => {});
  function killGroup() {
    if (killed || child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL");
      killed = true;
    } catch (error) {
      // ESRCH: the group is gone. EPERM is macOS answering for a group that
      // still exists and holds nothing to signal — a server that ended by
      // itself, its descendants not yet reaped.
      const { code } = error as NodeJS.ErrnoException;
      if (code !== "ESRCH" && code !== "EPERM") throw error;
      killed = true;
    }
  }
  function removeListeners() {
    process.off("exit", killGroup);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
  }
  function stop() {
    stopping ??= (async () => {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        killGroup();
        await Promise.race([
          closed,
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => reject(new Error("Docs test server did not close")), 5_000);
          }),
        ]);
      } finally {
        clearTimeout(timeout);
        removeListeners();
      }
    })();
    return stopping;
  }
  function interrupt(signal: NodeJS.Signals) {
    void stop()
      .catch((error: unknown) => console.error(error))
      .finally(() => {
        process.exit(signal === "SIGINT" ? 130 : 143);
      });
  }
  /**
   * Puts the limit on one request to this server: when `waited` has heard
   * nothing for `limitMs`, it is destroyed with an error naming the request
   * and the wait. What is counted is silence, not the whole answer. The
   * server's group is ended in the same turn, so the requests behind this
   * one are reset or refused instead of each waiting the same silence out;
   * the error goes first, or the dying server's close would be what the
   * caller sees.
   */
  function answerWithin<W extends Waited>(
    waited: W,
    method: string,
    target: string,
    limitMs = ANSWER_SILENCE_MS,
  ): W {
    waited.setTimeout(limitMs, () => {
      try {
        killGroup();
      } finally {
        waited.destroy(
          new Error(
            `Docs test server sent nothing for ${limitMs / 1_000}s to ${method} ${target}; the server was ended`,
          ),
        );
      }
    });
    return waited;
  }
  process.on("exit", killGroup);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  return { child, spawned, stop, answerWithin };
}

/** {@link spawnTestServer}'s limit on one request, as a test keeps it beside `stop`. */
export type AnswerWithin = ReturnType<typeof spawnTestServer>["answerWithin"];

/** The arguments that start `server.mts` on a kernel-chosen loopback port. */
export const LOOPBACK_SERVER_ARGS = ["--hostname", "127.0.0.1", "--port", "0"];

const LISTENING = /^\[docs\] listening on (http:\/\/127\.0\.0\.1:\d+)$/m;

/**
 * The origin the server prints once it is bound and prepared. The server
 * chose the port itself (`--port 0`), so this line is the only place the
 * number exists; the stream keeps draining after the match. Rejects when the
 * child exits first, or lives `limitMs` without printing the line, with
 * everything it wrote. The child is left to the caller's `stop`.
 */
export function listeningOrigin(
  child: ChildProcess,
  output: () => string,
  limitMs = LISTENING_MS,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let seen: string | undefined = "";
    const timeout = setTimeout(() => {
      seen = undefined;
      reject(
        new Error(`Docs test server printed no listening line in ${limitMs / 1_000}s\n${output()}`),
      );
    }, limitMs);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (seen === undefined) return;
      seen += String(chunk);
      const match = LISTENING.exec(seen);
      if (match === null) return;
      seen = undefined;
      clearTimeout(timeout);
      resolve(match[1] as string);
    });
    child.once("exit", (code) => {
      clearTimeout(timeout);
      reject(new Error(`Docs test server exited (code ${code}) before listening\n${output()}`));
    });
  });
}

const LATE_STARTUP_LINE = /^\[MDX\] generated files in \d+(?:\.\d+)?ms\n/m;

/**
 * `stdout` without the one line the start writes late. `createMDX()` in
 * `next.config.mjs` starts writing `.source` and does not wait for it, and
 * says so when the last file is written: before the listening line, after it,
 * after the first answer, or — started with the plugin's own variable set, or
 * when the writing fails — never. A test that holds that no request wrote a
 * line passes both sides of its comparison through here, so the two are equal
 * wherever the line fell.
 *
 * Only the first such line is taken, and only whole, alone on its line: the
 * start writes it once, so a second is a request's and stays to be seen.
 */
export function withoutLateStartupLine(stdout: string): string {
  return stdout.replace(LATE_STARTUP_LINE, "");
}
