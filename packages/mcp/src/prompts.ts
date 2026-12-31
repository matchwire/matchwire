import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";

/**
 * The prompts layer of the MCP first voice provides three user-selectable prompts that clients can surface as a
 * menu, so a person can pick a good first move instead of typing one from scratch.
 *
 * All three are ENGLISH (Language policy: model-facing, not locale-rendered), carry no forbidden-promise
 * vocabulary and no internal ticket token, and name only real `productTools`. Their wire surface — `{name,
 * title, description, arguments }` — is frozen byte-for-byte by `prompt-surface.test.ts` against
 * `contracts/prompts/<name>.v1.json`, the same additive-only mechanism the tool contracts use.
 *
 * The prompts are candidate-oriented (the person picking from the menu is the job-seeker), so the menu is served
 * on the candidate face only: `createMcpServer` calls this for a candidate-realm credential and registers no
 * prompt for an employer-realm one (ADR-0171). A tool a prompt names is in the `tools/list` of the connection
 * the prompt is served on (`candidate-parity-prose.test.ts`).
 */
export function registerProductPrompts(server: McpServer): void {
  server.registerPrompt(
    "getting-started",
    {
      title: "Getting started: what you can do here",
      description:
        "Explain what this matchwire connection can do and lead with a summary of where " +
        "things stand. A good first move on a fresh connection.",
    },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "I just connected the matchwire MCP server. In one turn, tell me what I can do here, then show me where things stand.\n\nmatchwire is a talent marketplace you act in as me. Read my situation freely. Act for me with the same meaning as my own screen: Save or Unsave a job privately (annotate_interest), apply or answer a proposal with Interested (express_interest), Pass on a match (pass_match_card), answer terms a company proposed without a job (answer_proposal), reply in a chat (reply_to_conversation), ask a company for another job in our chat (request_proposal), answer an interview slot (respond_interview_slot), continue or withdraw after an interview (record_interview_intent), answer a material ask (share_material or decline_material_request), update my profile or my desired conditions (update_candidate_profile, save_conditions), within the scopes I granted when I connected you; a write outside them refuses with insufficient_scope, and nothing else stands between you and the answer.\n\nStart by summarizing my current status: read get_candidate_profile (who I am and my desired conditions: occupations, locations, salary, office frequency) and count_jobs_in_frame (how many jobs open for applications fit those conditions; list_jobs_in_frame lists them, newest first), then call list_person_interests, list_selections, list_conversations, and list_notification_deliveries. Then give me a short, plain-language overview and suggest one or two next steps. This turn is the summary, so read only; act in the turns after it.",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "current-status",
    {
      title: "Current status: summarize where I stand",
      description:
        "Read-only status summary: selection records, then chats, then the recent " +
        "event feed, folded into a plain-language overview of what is waiting on whom.",
    },
    () => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: "Summarize where I stand on matchwire right now. This is read-only, so do not write anything.\n\nFollow this order:\n1. get_candidate_profile and count_jobs_in_frame: my desired conditions (occupations, locations, salary, office frequency) and how many jobs open for applications currently fit them (list_jobs_in_frame lists them, newest first, if I ask which).\n2. list_selections: my selection records and their current state.\n3. list_conversations: my chats and whether I have replied; open one with get_conversation if you need the messages.\n4. list_notification_deliveries: the recent event feed; notices omit the content, so re-fetch any subject through its own read tool (a chat via get_conversation, a selection record via get_selection).\n\nThen give me a concise status in plain language: what is new, what is waiting on me, and what is waiting on someone else. Whatever waits on me, you can answer as me in a later turn, within the scopes I granted you, with the tool that kind of item names (an interview slot: respond_interview_slot; a match: express_interest or pass_match_card, a chat: reply_to_conversation; a material ask: share_material or decline_material_request). This turn stays read-only, so name what you would do and stop there.",
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "update-my-profile",
    {
      title: "Update my profile: fold new facts into my profile",
      description:
        "Read the current profile, identify changes from what we discussed (or the " +
        "optional material), and save it within the profile scope this connection was granted.",
      argsSchema: {
        material: z
          .string()
          .max(4000)
          .optional()
          .describe(
            "Optional notes, resume text, or facts to fold into the profile. If omitted, " +
              "use what we discussed.",
          ),
      },
    },
    ({ material }) => ({
      messages: [
        {
          role: "user",
          content: {
            type: "text",
            text: `Help me correct or extend my matchwire profile.\n\n1. Read my current profile with get_candidate_profile and note its version.\n2. Take the material below (or, if it is empty, what we discussed) and work out the MINIMAL diff: change only what is genuinely new or wrong, and keep everything else exactly as it is.\n3. If the change is ONLY my desired conditions (occupations, locations, salary, office frequency, current salary), save it with save_conditions: it merges by section, so nothing else can move. Resolve occupation names with search_occupations and save each hit as { id } (a name riding along is not stored: reads return it in my language); a name with no hit can be passed as { name } alone and becomes an occupation of its own. Otherwise save with update_candidate_profile, passing the version you read as expectedVersion. Tag any claim you author in its entry's provenance field: observed for what you saw evidence for, inferred for what you concluded, provided for what I stated myself.\n\nUpdating my profile needs the profile scope this connection was granted: without it the write refuses with insufficient_scope and nothing is filed, so tell me, and I will widen the grant by reconnecting. Show me the diff before you save.\n\nMaterial:\n${material ?? "(none provided; use what we discussed above)"}`,
          },
        },
      ],
    }),
  );
}
