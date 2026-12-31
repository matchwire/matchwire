import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import {
  allMarkers,
  createReaderProbe,
  PROBE_FILLER_TOOLS,
  PROBE_LONG_LENGTH,
  PROBE_MARKERS,
  PROBE_STEP,
} from "./reader-probe";

/**
 * A probe that lost a marker would report "not given" for a text that the
 * client did pass on. So the one thing held here is that every kind of text
 * the probe serves carries its marker, at the place the probe says.
 */
async function connected(options: { many: boolean }) {
  const server = createReaderProbe(options);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

/** Each numbered marker of `series` ends at the character its number names, and the text ends with the last. */
function expectNumbered(text: string | undefined, series: string) {
  const markers = allMarkers().numbered[series] ?? [];
  expect(markers).toHaveLength(PROBE_LONG_LENGTH / PROBE_STEP);
  expect(text).toHaveLength(PROBE_LONG_LENGTH);
  expect(Buffer.byteLength(text ?? "", "utf8")).toBe(PROBE_LONG_LENGTH);
  expect(
    markers.map((marker) => (text ?? "").indexOf(marker) + marker.length),
    series,
  ).toEqual(markers.map((_, index) => (index + 1) * PROBE_STEP));
}

describe("the reader probe", () => {
  it("serves every kind of text with its own marker", async () => {
    const { client, close } = await connected({ many: false });
    try {
      const instructions = client.getInstructions();
      expect(instructions?.startsWith(PROBE_MARKERS.instructions)).toBe(true);
      expectNumbered(instructions, "INS");

      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["probe_echo", "probe_long"]);
      const [echo, long] = tools;
      expect(echo?.title).toBe(PROBE_MARKERS.toolTitle);
      expect(echo?.description?.startsWith(PROBE_MARKERS.toolDescription)).toBe(true);
      expect(echo?.annotations?.title).toBe(PROBE_MARKERS.annotationTitle);
      expect(echo?.inputSchema.properties?.word).toMatchObject({
        description: PROBE_MARKERS.inputField,
      });
      expect(echo?.outputSchema).toMatchObject({
        properties: { marker: { description: PROBE_MARKERS.outputField } },
      });
      expectNumbered(long?.description, "DESC");
      expectNumbered(
        (long?.inputSchema.properties?.word as { description?: string } | undefined)?.description,
        "FIELD",
      );

      const { prompts } = await client.listPrompts();
      expect(prompts).toHaveLength(1);
      expect(prompts[0]?.title).toBe(PROBE_MARKERS.promptTitle);
      expect(prompts[0]?.description).toBe(PROBE_MARKERS.promptDescription);
      const prompt = await client.getPrompt({ name: "probe_prompt" });
      expect(prompt.messages).toEqual([
        { role: "user", content: { type: "text", text: PROBE_MARKERS.promptBody } },
      ]);

      const result = await client.callTool({ name: "probe_echo", arguments: {} });
      expect(result.structuredContent).toEqual({ marker: PROBE_MARKERS.structuredResult });
      expect(result.content).toEqual([{ type: "text", text: PROBE_MARKERS.textResult }]);

      // No marker is part of another, so one that an AI repeats names one kind of text.
      const kinds = Object.values(PROBE_MARKERS);
      for (const kind of kinds) {
        expect(kinds.filter((other) => other.includes(kind))).toEqual([kind]);
      }
    } finally {
      await close();
    }
  });

  it("adds the filler tools only when asked, each with its marker", async () => {
    const { client, close } = await connected({ many: true });
    try {
      const { tools } = await client.listTools();
      const fillers = tools.filter((tool) => tool.name.startsWith("probe_filler_"));
      expect(fillers).toHaveLength(PROBE_FILLER_TOOLS);
      expect(tools).toHaveLength(PROBE_FILLER_TOOLS + 2);
      for (const filler of fillers) {
        const number = filler.name.slice("probe_filler_".length);
        expect(filler.description).toBe(
          `${PROBE_MARKERS.fillerDescription}-${number} Does nothing.`,
        );
      }
    } finally {
      await close();
    }
  });
});
