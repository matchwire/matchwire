/**
 * How the party world and the UI session say that a release they had
 * registered did not complete. Any other rejection of a failed start or of a
 * close has released everything they registered. A database clone lost while
 * it was still being acquired is registered with neither — the caller's
 * namespace cleanup drops it.
 */
export class QualityCleanupFailure extends Error {}

/**
 * What a failed release or a failed start said, for test output only: one line, at most 200
 * characters, with every URL replaced — a connection string never reaches a log.
 */
export function failureReason(error: unknown) {
  const message = error instanceof Error ? error.message : "non-error rejection";
  const line = (message.split("\n", 1)[0] ?? "").replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[url]");
  return line.length > 200 ? line.slice(0, 200) : line;
}

/** One `Error` naming each failed release and its reason, for the `cause` of a cleanup failure. */
export function cleanupCause(failures: readonly { name: string; reason: string }[]) {
  return failures.length === 0
    ? undefined
    : new Error(failures.map((failure) => `${failure.name}: ${failure.reason}`).join("; "));
}

/**
 * Release every acquired resource, in reverse order, even after a partial initialization.
 * A release that throws is remembered under the name it was registered with.
 */
export class QualityResources {
  private releases: { name: string; release: () => Promise<void> }[] = [];
  private failed: { name: string; reason: string }[] = [];
  add(release: () => Promise<void>, name = "unnamed") {
    this.releases.push({ name, release });
  }
  /** The releases that threw, in the order they ran. */
  failures(): readonly { name: string; reason: string }[] {
    return this.failed;
  }
  async close(): Promise<boolean> {
    const releases = this.releases.splice(0).reverse();
    let clean = true;
    for (const { name, release } of releases) {
      try {
        await release();
      } catch (error) {
        clean = false;
        this.failed.push({ name, reason: failureReason(error) });
      }
    }
    return clean;
  }
}
