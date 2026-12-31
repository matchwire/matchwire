/**
 * A server that shows which texts of an MCP server a client gives to its AI.
 * It holds markers and no product text, and it reads and writes nothing.
 *
 * Start it over stdio from the repository root:
 *
 *   node --experimental-strip-types packages/mcp/src/testing/reader-probe.ts
 *
 * `--many` adds 100 further tools, to show what a client does with a long
 * list. `--markers` prints every marker as JSON and exits.
 *
 * How to read a run:
 *
 * 1. Connect the server to a client and ask the AI to list every marker it
 *    can see, without calling a tool. A marker is a word that starts with
 *    `MWPROBE-`. Each kind of text carries its own marker, so the list says
 *    which kinds the client passed on.
 * 2. The instructions, the description of `probe_long` and the description
 *    of its input field carry one numbered marker every 256 characters up to
 *    8,192. A numbered marker ends at the character its number names, so the
 *    highest one that the AI repeats shows where the client cut the text.
 *    The three letters after the number cannot be guessed: compare them with
 *    the output of `--markers` before you believe a number.
 * 3. Ask the AI to call `probe_echo` and to list the markers of the answer.
 *    The structured result and the text block carry different markers.
 *
 * Compare the markers from the default run and the run with `--many`.
 * ADR-0073 explains which text each reader needs.
 */

import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

/** The distance between two numbered markers, and the length of a long text. */
export const PROBE_STEP = 256;
export const PROBE_LONG_LENGTH = 8192;
export const PROBE_FILLER_TOOLS = 100;

/** One marker per kind of text. A kind that a client keeps from its AI never shows its marker. */
export const PROBE_MARKERS = {
  instructions: "MWPROBE-INSTRUCTIONS",
  toolTitle: "MWPROBE-TOOL-TITLE",
  toolDescription: "MWPROBE-TOOL-DESCRIPTION",
  annotationTitle: "MWPROBE-ANNOTATION-TITLE",
  inputField: "MWPROBE-INPUT-FIELD",
  outputField: "MWPROBE-OUTPUT-FIELD",
  promptTitle: "MWPROBE-PROMPT-TITLE",
  promptDescription: "MWPROBE-PROMPT-DESCRIPTION",
  promptBody: "MWPROBE-PROMPT-BODY",
  structuredResult: "MWPROBE-RESULT-STRUCTURED",
  textResult: "MWPROBE-RESULT-TEXT",
  fillerDescription: "MWPROBE-FILLER-DESCRIPTION",
} as const;

/** Three letters that follow from the series and the offset and from nothing an AI can see. */
function check(series: string, offset: number): string {
  let state = offset * 2654435761 + series.length * 40503;
  for (const letter of series) state = (state * 31 + letter.charCodeAt(0)) % 4294967296;
  let letters = "";
  for (let index = 0; index < 3; index += 1) {
    letters += String.fromCharCode(97 + (state % 26));
    state = Math.floor(state / 26);
  }
  return letters;
}

/** The numbered marker of `series` that ends at character `offset` of its text. */
export function numberedMarker(series: string, offset: number): string {
  return `MWPROBE-${series}-${String(offset).padStart(4, "0")}-${check(series, offset)}`;
}

/**
 * A text of {@link PROBE_LONG_LENGTH} characters, all of one byte each. It
 * opens with `opening`, and the numbered marker of every step ends at the
 * character its number names.
 */
export function longText(series: string, opening: string): string {
  let text = "";
  for (let offset = PROBE_STEP; offset <= PROBE_LONG_LENGTH; offset += PROBE_STEP) {
    const marker = ` ${numberedMarker(series, offset)}`;
    const head = offset === PROBE_STEP ? `${opening} ` : "";
    text += `${head}${".".repeat(PROBE_STEP - head.length - marker.length)}${marker}`;
  }
  return text;
}

const SERIES = { instructions: "INS", toolDescription: "DESC", inputField: "FIELD" } as const;

/** Every marker of the probe, for a reader who checks what an AI repeated. */
export function allMarkers(): { kinds: typeof PROBE_MARKERS; numbered: Record<string, string[]> } {
  const numbered: Record<string, string[]> = {};
  for (const series of Object.values(SERIES)) {
    numbered[series] = [];
    for (let offset = PROBE_STEP; offset <= PROBE_LONG_LENGTH; offset += PROBE_STEP) {
      numbered[series].push(numberedMarker(series, offset));
    }
  }
  return { kinds: PROBE_MARKERS, numbered };
}

export function createReaderProbe(options: { many: boolean }): McpServer {
  const server = new McpServer(
    { name: "matchwire-reader-probe", version: "0.0.0" },
    { instructions: longText(SERIES.instructions, PROBE_MARKERS.instructions) },
  );

  server.registerTool(
    "probe_echo",
    {
      title: PROBE_MARKERS.toolTitle,
      description: `${PROBE_MARKERS.toolDescription} Returns markers and does nothing else.`,
      annotations: { title: PROBE_MARKERS.annotationTitle, readOnlyHint: true },
      inputSchema: z.object({ word: z.string().optional().describe(PROBE_MARKERS.inputField) }),
      outputSchema: z.object({ marker: z.string().describe(PROBE_MARKERS.outputField) }),
    },
    async () => ({
      structuredContent: { marker: PROBE_MARKERS.structuredResult },
      content: [{ type: "text", text: PROBE_MARKERS.textResult }],
    }),
  );

  server.registerTool(
    "probe_long",
    {
      title: "Probe long texts",
      description: longText(SERIES.toolDescription, "A long description."),
      annotations: { readOnlyHint: true },
      inputSchema: z.object({
        word: z.string().optional().describe(longText(SERIES.inputField, "A long field.")),
      }),
      outputSchema: z.object({ marker: z.string() }),
    },
    async () => ({
      structuredContent: { marker: PROBE_MARKERS.structuredResult },
      content: [{ type: "text", text: PROBE_MARKERS.textResult }],
    }),
  );

  server.registerPrompt(
    "probe_prompt",
    { title: PROBE_MARKERS.promptTitle, description: PROBE_MARKERS.promptDescription },
    () => ({
      messages: [{ role: "user", content: { type: "text", text: PROBE_MARKERS.promptBody } }],
    }),
  );

  if (options.many) {
    for (let index = 1; index <= PROBE_FILLER_TOOLS; index += 1) {
      const number = String(index).padStart(3, "0");
      server.registerTool(
        `probe_filler_${number}`,
        {
          title: `Filler ${number}`,
          description: `${PROBE_MARKERS.fillerDescription}-${number} Does nothing.`,
          annotations: { readOnlyHint: true },
          inputSchema: z.object({}),
        },
        async () => ({ content: [{ type: "text", text: "nothing" }] }),
      );
    }
  }

  return server;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--markers")) {
    process.stdout.write(`${JSON.stringify(allMarkers(), null, 2)}\n`);
  } else {
    await createReaderProbe({ many: process.argv.includes("--many") }).connect(
      new StdioServerTransport(),
    );
  }
}
