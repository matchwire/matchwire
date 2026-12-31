#!/usr/bin/env node
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const TURBO_BIN = join(REPO_ROOT, "node_modules/.bin/turbo");
const HARNESS_ANTHROPIC_BASE_URL = "https://api.anthropic.com";
const FORWARDED_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

// Watch can add downstream packages to the scope after a library edit.
// Name the app tasks so each library writes dist through ^build alone.
export const TURBO_ARGS = Object.freeze([
  "watch",
  "@matchwire/web#dev",
  "@matchwire/docs#dev",
  "@matchwire/backend#dev",
  "@matchwire/backend#dev:worker",
  "--env-mode=loose",
  "--experimental-write-cache",
]);

/** Copy the dev environment, omitting only the pathless harness default. */
export function devChildEnv(sourceEnv) {
  const childEnv = { ...sourceEnv };
  if (childEnv.ANTHROPIC_BASE_URL === HARNESS_ANTHROPIC_BASE_URL) {
    delete childEnv.ANTHROPIC_BASE_URL;
  }
  return childEnv;
}

function mirrorChildOutcome(child, parentProcess) {
  return new Promise((resolve, reject) => {
    const signalHandlers = new Map();
    let settled = false;

    const cleanup = () => {
      for (const [signal, handler] of signalHandlers) {
        parentProcess.off(signal, handler);
      }
    };

    for (const signal of FORWARDED_SIGNALS) {
      const handler = () => {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill(signal);
        }
      };
      signalHandlers.set(signal, handler);
      parentProcess.on(signal, handler);
    }

    child.once("error", (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });

    child.once("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();

      if (signal !== null) {
        parentProcess.kill(parentProcess.pid, signal);
        resolve({ code: null, signal });
        return;
      }

      parentProcess.exitCode = code ?? 1;
      resolve({ code: code ?? 1, signal: null });
    });
  });
}

export function runDev({
  command = TURBO_BIN,
  args = [...TURBO_ARGS, ...process.argv.slice(2)],
  cwd = REPO_ROOT,
  env = devChildEnv(process.env),
  parentProcess = process,
} = {}) {
  const child = spawn(command, args, { cwd, env, stdio: "inherit" });
  return mirrorChildOutcome(child, parentProcess);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    await runDev();
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
