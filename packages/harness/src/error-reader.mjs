#!/usr/bin/env node
// Runs the isolated reader on one production error (ADR-0209 rules 2 and 3):
//   node packages/harness/src/error-reader.mjs <facts file> <material
//     directory> <copy tar> <procedure file> <out directory>
// started by a model-free stage of a workflow, from a checkout of this tree at
// a pinned release. It is not a bin.
//
// This process holds the model's key and runs no model. It reads nothing but
// the four things it is handed and calls no `gh`: the stage that starts it
// gathered the error as data (the material directory, which becomes the
// read-only `/in`), archived the tree the error came from (the copy tar),
// chose the procedure the agent is started on, and wrote the five facts that
// say which error and which commit this is. It has `runIsolatedReader`
// (isolated-reader.mjs) run an agent on them in a container on a network with
// no route out, and seals what the agent left: it writes `verdict.json` and
// `fix.patch` itself, from the facts, from the agent's two words (verdict,
// reason) and from the difference in the copy, and hands the pair out only
// when `readErrorVerdict` accepts it.
//
// It cannot tell whether the copy tar is the tree of `baseSha`: reading the
// repository would take a credential. A copy of another tree yields a patch
// that does not apply to `baseSha`, which the step that applies it refuses.
//
// Exit status: 0 with the pair in `<out>/issue-<queueIssue>-<baseSha>/`; 1
// when the run produced no valid pair; 2 when it refused to start anything.
// Whenever the agent ran, `<out>/issue-<queueIssue>-<baseSha>.log` holds what
// it and the relays printed; that record carries the error's text through the
// agent and is for a person, never for a stage that runs a model.
//
// Standard output is the pair's path at exit 0 and nothing else. Standard
// error is fixed sentences, numbers and exit statuses: never a word of the
// material, and never a word of the agent's.
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ERROR_FACT_FORMS,
  ERROR_FACT_KEYS,
  ERROR_VERDICT_SCHEMA,
  ERROR_VERDICTS,
  errorPairName,
  readErrorVerdict,
  serializeErrorVerdict,
} from "./error-verdict.mjs";
import { defaultRun, PROMPT_PATH, runIsolatedReader } from "./isolated-reader.mjs";
import { MODEL } from "./update-reader.mjs";
import { PATCH_FILE, VERDICT_FILE } from "./update-verdict.mjs";

/**
 * The variable the model's key arrives in. The entry point reads it and takes
 * it out of this process's environment, so the key reaches one child: the
 * docker client that starts the model relay.
 */
export const KEY_VARIABLE = "MW_ERROR_READER_MODEL_KEY";
export const FACTS_MAX_BYTES = 4096;
export const MATERIAL_MAX_FILES = 50;
export const MATERIAL_MAX_BYTES = 2 * 1024 * 1024;
export const PROMPT_MAX_BYTES = 64 * 1024;
/** The name the procedure takes in `/in`, which the material may not hold. */
const PROMPT_NAME = basename(PROMPT_PATH);

/** `path` as a readable regular file (never a link to one) of 1 to `max` bytes, or null. */
function regularFile(path, max = Number.MAX_SAFE_INTEGER) {
  try {
    const stat = lstatSync(path);
    accessSync(path, constants.R_OK);
    return stat.isFile() && stat.size >= 1 && stat.size <= max ? stat : null;
  } catch {
    return null;
  }
}

/** The five facts of the file at `path`, or why it is refused: `{facts}` or `{refusal}`. */
export function readFacts(path) {
  if (!regularFile(path, FACTS_MAX_BYTES)) {
    return { refusal: `it is not a readable regular file of at most ${FACTS_MAX_BYTES} bytes` };
  }
  let value;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { refusal: "it is not JSON" };
  }
  const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isObject || Object.keys(value).sort().join() !== [...ERROR_FACT_KEYS].sort().join()) {
    return { refusal: `its keys are not exactly ${ERROR_FACT_KEYS.join(", ")}` };
  }
  const facts = {};
  for (const key of ERROR_FACT_KEYS) {
    if (!ERROR_FACT_FORMS[key](value[key])) return { refusal: `${key} is outside its form` };
    facts[key] = value[key];
  }
  return { facts };
}

/** Why the directory at `path` cannot become `/in`, or null. */
export function materialRefusal(path) {
  const pending = [path];
  let files = 0;
  let bytes = 0;
  try {
    if (!lstatSync(path).isDirectory()) return "it is not a directory";
    while (pending.length > 0) {
      const dir = pending.pop();
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (dir === path && entry.name === PROMPT_NAME) {
          return `it holds a ${PROMPT_NAME}, the name the procedure takes`;
        }
        if (entry.isDirectory()) {
          pending.push(join(dir, entry.name));
        } else if (entry.isFile()) {
          files += 1;
          bytes += lstatSync(join(dir, entry.name)).size;
          accessSync(join(dir, entry.name), constants.R_OK);
        } else {
          return "it holds an entry that is neither a regular file nor a directory";
        }
        if (files > MATERIAL_MAX_FILES) return `it holds over ${MATERIAL_MAX_FILES} files`;
        if (bytes > MATERIAL_MAX_BYTES) return `it holds over ${MATERIAL_MAX_BYTES} bytes`;
      }
    }
  } catch {
    return "it cannot be listed or read";
  }
  return null;
}

/**
 * @param {string[]} argv `<facts file> <material directory> <copy tar> <procedure file> <out directory>`
 * @param {{key?: string, run?: typeof defaultRun, env?: NodeJS.ProcessEnv,
 *   log?: (line: string) => void, out?: (line: string) => void}} [seams]
 *   `key` is the model's key; `env` is what every child is started with, and
 *   does not hold the key; `log` writes standard error and `out` standard output.
 * @returns {number} the exit status
 */
export function runErrorReader(
  argv,
  { key = "", run = defaultRun, env = process.env, log = console.error, out = console.log } = {},
) {
  const [factsArg, materialArg, copyArg, promptArg, outArg, ...rest] = argv;
  if (!outArg || rest.length) {
    log(
      "usage: error-reader <facts file> <material directory> <copy tar> <procedure file> <out directory>",
    );
    return 2;
  }
  const refuse = (what) => {
    log(`error-reader: ${what} — nothing was started`);
    return 2;
  };
  if (key.trim() === "") return refuse(`${KEY_VARIABLE} holds no key`);
  const { facts, refusal } = readFacts(factsArg);
  if (refusal) return refuse(`the facts file is refused: ${refusal}`);
  const material = materialRefusal(materialArg);
  if (material) return refuse(`the material directory is refused: ${material}`);
  if (!regularFile(copyArg)) return refuse("the copy tar is not a readable regular file");
  if (!regularFile(promptArg, PROMPT_MAX_BYTES)) {
    return refuse(
      `the procedure is not a readable regular file of at most ${PROMPT_MAX_BYTES} bytes`,
    );
  }
  const outRoot = resolve(outArg);
  const pairName = errorPairName(facts.queueIssue, facts.baseSha);
  if (existsSync(join(outRoot, pairName))) {
    return refuse(`the pair of issue ${facts.queueIssue} is already in the out directory`);
  }
  // Made before anything starts: a run whose pair and record have nowhere to
  // go would spend the model and leave nothing.
  let scratch;
  try {
    mkdirSync(outRoot, { recursive: true });
    accessSync(outRoot, constants.W_OK);
    scratch = mkdtempSync(join(tmpdir(), "mw-error-reader-"));
  } catch {
    return refuse("the out directory or the scratch directory cannot be made or written");
  }
  let records = "";
  const none = (why) => {
    log(`error-reader: no pair was handed out for issue ${facts.queueIssue}: ${why}`);
    return 1;
  };
  try {
    const read = runIsolatedReader(
      {
        name: `mw-error-reader-${facts.queueIssue}`,
        materialDir: resolve(materialArg),
        copyTar: resolve(copyArg),
        promptFile: resolve(promptArg),
        model: MODEL,
        key,
        upstream: env.MW_ERROR_READER_UPSTREAM,
      },
      { run, env },
    );
    records = read.records;
    // `step` is the failure without anything a command printed.
    if (!read.ok) return none(read.step);

    // Sealing. The agent's words are two; every other key of the verdict is
    // written here, from the facts this process was handed.
    const { answer, patch } = read;
    if (!ERROR_VERDICTS.includes(answer.verdict)) return none("the verdict is not one of the two");
    if ((answer.verdict === "fixed") !== patch.length > 0) {
      return none(`the verdict is ${answer.verdict} and the copy differs by ${patch.length} bytes`);
    }
    const pair = join(scratch, pairName);
    mkdirSync(pair);
    if (patch.length > 0) writeFileSync(join(pair, PATCH_FILE), patch);
    writeFileSync(
      join(pair, VERDICT_FILE),
      serializeErrorVerdict({
        schema: ERROR_VERDICT_SCHEMA,
        ...facts,
        verdict: answer.verdict,
        reason: answer.reason,
        patch:
          patch.length > 0
            ? {
                file: PATCH_FILE,
                sha256: createHash("sha256").update(patch).digest("hex"),
                bytes: patch.length,
              }
            : null,
        producedAt: `${new Date().toISOString().slice(0, 19)}Z`,
      }),
    );
    const sealed = readErrorVerdict(pair);
    if (!sealed.ok) return none(`the pair is invalid (${sealed.code})`);
    renameSync(pair, join(outRoot, pairName));
    out(join(outRoot, pairName));
    return 0;
  } catch (error) {
    return none(`an error of the kind ${error.code ?? error.name}`);
  } finally {
    if (records) {
      try {
        writeFileSync(join(outRoot, `${pairName}.log`), records);
      } catch (error) {
        log(
          `error-reader: the record of issue ${facts.queueIssue} was not written (${error.code})`,
        );
      }
    }
    rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const key = process.env[KEY_VARIABLE] ?? "";
  delete process.env[KEY_VARIABLE];
  process.exit(runErrorReader(process.argv.slice(2), { key }));
}
