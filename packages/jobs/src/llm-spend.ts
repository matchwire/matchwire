/**
 * The worker's import path for the daily LLM spend ledger's one entry point
 * (ADR-0199). The seam itself lives in `@matchwire/db`, because the screens
 * and the MCP tools spend from the same ledger and do not load the worker's
 * modules for it.
 */
export { spendLlmAttempt } from "@matchwire/db";
