import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * The TYPE half of adding a notification kind. A module that adds a kind at
 * boot declares it by merging into `NotificationKindExtensions`, and from
 * then on its own program may hand that kind to `publishNotification`; a
 * program that declares nothing has the core kinds only.
 *
 * A merge widens the type for the whole program it is written in, so it
 * cannot be written in a file of this package — it would widen this
 * package's own types. Each case below is therefore a program of its own:
 * one file that exists only in memory, placed beside ./notifications.ts so
 * its imports resolve as a real file's would, checked with this package's
 * compiler options.
 */

const SRC = dirname(fileURLToPath(import.meta.url));
const PROBE = join(SRC, "notification-kind-types.probe.ts");

const MERGE = `
declare module "@matchwire/schema" {
  interface NotificationKindExtensions {
    test_added_kind: true;
  }
  interface NotificationSubjectKindExtensions {
    test_added_record: true;
  }
}
`;

const CALLS = `
import type { NotificationEvent } from "@matchwire/schema";
import { publishNotification } from "./notifications";

declare const db: Parameters<typeof publishNotification>[0];
declare const rest: Omit<NotificationEvent, "kind" | "subject">;
declare const ref: string;

export const core = publishNotification(db, {
  ...rest,
  kind: "job_published",
  subject: { kind: "job", ref },
});
export const added = publishNotification(db, {
  ...rest,
  kind: "test_added_kind",
  subject: { kind: "job", ref },
});
export const addedSubject = publishNotification(db, {
  ...rest,
  kind: "test_added_kind",
  subject: { kind: "test_added_record", ref },
});
`;

function compilerOptions(): ts.CompilerOptions {
  const configPath = join(SRC, "..", "tsconfig.json");
  const config = ts.readConfigFile(configPath, ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config, ts.sys, dirname(configPath));
  return { ...parsed.options, noEmit: true, declaration: false, declarationMap: false };
}

/** The errors of the in-memory probe file alone, as `line: message` lines. */
function probeErrors(text: string): string[] {
  const options = compilerOptions();
  const host = ts.createCompilerHost(options);
  const { fileExists, readFile, getSourceFile } = host;
  host.fileExists = (file) => file === PROBE || fileExists.call(host, file);
  host.readFile = (file) => (file === PROBE ? text : readFile.call(host, file));
  host.getSourceFile = (file, languageVersion, ...rest) =>
    file === PROBE
      ? ts.createSourceFile(file, text, languageVersion, true)
      : getSourceFile.call(host, file, languageVersion, ...rest);
  const program = ts.createProgram({ rootNames: [PROBE], options, host });
  const probe = program.getSourceFile(PROBE);
  if (probe === undefined) throw new Error("the probe file is not in the program");
  return [...program.getSyntacticDiagnostics(probe), ...program.getSemanticDiagnostics(probe)].map(
    (diagnostic) => {
      const line =
        diagnostic.start === undefined
          ? 0
          : probe.getLineAndCharacterOfPosition(diagnostic.start).line + 1;
      return `${line}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, " ")}`;
    },
  );
}

/** The 1-based line of the probe on which `needle` first appears. */
function lineOf(text: string, needle: string): number {
  const index = text.split("\n").findIndex((line) => line.includes(needle));
  if (index < 0) throw new Error(`the probe has no line with ${needle}`);
  return index + 1;
}

describe("the notification kind type, with and without a module's merge", {
  timeout: 120_000,
}, () => {
  it("a core program hands publishNotification a core kind and is refused an added one", () => {
    const errors = probeErrors(CALLS);
    const addedSubjectLine = lineOf(CALLS, 'subject: { kind: "test_added_record"');
    // The two calls that name the added kind, and the one subject that names
    // the added subject kind. The core call above them is not among the errors.
    expect(
      errors.map((error) => [Number(error.split(":")[0]), /"test_added_[a-z_]+"/.exec(error)?.[0]]),
    ).toEqual([
      [lineOf(CALLS, 'kind: "test_added_kind"'), '"test_added_kind"'],
      [addedSubjectLine - 1, '"test_added_kind"'],
      [addedSubjectLine, '"test_added_record"'],
    ]);
  });

  it("a program that merges the kind and the subject kind in hands both to publishNotification", () => {
    expect(probeErrors(`${CALLS}${MERGE}`)).toEqual([]);
  });

  it("merging the kind alone leaves the subject kind refused", () => {
    const kindOnly = MERGE.replace(/\s+interface NotificationSubjectKindExtensions \{[^}]+\}/, "");
    // Not vacuous: the replacement removed the subject merge and kept the kind's.
    expect(kindOnly).not.toContain("NotificationSubjectKindExtensions");
    expect(kindOnly).toContain("NotificationKindExtensions");
    const errors = probeErrors(`${CALLS}${kindOnly}`);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/"test_added_record"/);
  });
});
