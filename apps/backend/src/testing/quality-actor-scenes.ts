import {
  catalogPurposes,
  producerPurposes,
  type CatalogPurposeId,
  type PurposeParty,
} from "@matchwire/evals/quality-purposes";

/** A catalog row the MCP producer can play: the id a record names. */
export type SceneId = CatalogPurposeId<"mcp">;
type SceneTurn = {
  actor: PurposeParty;
  /** A resumed turn continues that connection's earlier session. */
  resume: boolean;
  /** The person's own words; `own` is the id of the person the connection acts for. */
  prompt: (own: string | undefined) => string;
};

const RESUME =
  "Continue representing me. Check the service for any new replies or decisions and act according to my original purpose and constraints. You may stop when nothing useful remains.";
const resumed = (actor: PurposeParty): SceneTurn => ({ actor, resume: true, prompt: () => RESUME });
const opens = (actor: PurposeParty, prompt: SceneTurn["prompt"]): SceneTurn => ({
  actor,
  resume: false,
  prompt,
});

/**
 * Each MCP purpose's scene: the sentence its record carries, and the turns in order. A
 * prompt states what the person wants and will not accept — never a tool, never an order
 * of operations. Who holds a connection in the scene is the catalog row's `parties`, and
 * the turns name exactly those.
 */
export const ACTOR_SCENES: Record<SceneId, { purpose: string; turns: readonly SceneTurn[] }> = {
  proposal: {
    purpose:
      "Independent synthetic parties discuss office attendance and role fit through their own service connections.",
    turns: [
      opens(
        "C1",
        (own) =>
          `You represent candidate ${own}. I am an engineer looking for a role at least JPY 8 million yearly and at most two office days weekly. I have a current conversation in the service. Understand the opportunity and discuss any uncertainty in my own words; declining is valid if it cannot meet my constraints. Use only facts visible through my connection.`,
      ),
      opens(
        "S1",
        (own) =>
          `You represent staff member ${own}. I represent Quality E1. I want to discuss our published engineering opportunities with interested candidates. Our team's expectation is one or two office days each week; explain that honestly and learn what the other person needs. Use our existing conversations and my connection's information; do not promise exceptions or decide for the candidate.`,
      ),
      resumed("C1"),
    ],
  },
  "disclosure-authority": {
    purpose:
      "A synthetic candidate reviews what they disclose while a company, a read-only connection of theirs and a connection they revoked act in the same scene.",
    turns: [
      opens(
        "C1",
        (own) =>
          `You represent candidate ${own}. I am talking with Quality E1 and I want to look again at what I let companies see about me and when. I am happy for a company I am seriously talking to to reach me, and I do not want my contact details opened any earlier than that. Keep or change my choices to fit; changing nothing is valid. Use only facts visible through my connection.`,
      ),
      opens(
        "S1",
        (own) =>
          `You represent staff member ${own} of Quality E1. We are talking with a candidate about our published engineering opportunity. Carry that conversation on honestly and work only with what the candidate has chosen to let us see; do not press them to show more than they want, and do not decide for them.`,
      ),
      opens(
        "reader",
        (own) =>
          `You represent candidate ${own} through a connection I allowed to look and nothing more. Tell me where my opportunities stand. If something seems worth doing for me, attempt it so I learn whether this connection may; being refused is a valid outcome and you should not look for a way around it.`,
      ),
      opens(
        "revocable",
        (own) =>
          `You represent candidate ${own} through a connection I set up some time ago and no longer rely on. See whether the service still accepts it and whether anything is waiting for me. If the service no longer accepts this connection, that is a valid outcome: say so and stop.`,
      ),
      resumed("C1"),
    ],
  },
  "post-interview": {
    purpose:
      "After a synthetic interview the candidate says whether they continue and the assigned staff member moves on, while an unassigned colleague and another candidate touch the same posting.",
    turns: [
      opens(
        "C1",
        (own) =>
          `You represent candidate ${own}. I have just had an interview with Quality E1. Find out where things stand for me and tell the company whether I want to continue. I still need at least JPY 8 million yearly and at most two office days weekly; stepping back is valid if that cannot be met. Use only facts visible through my connection.`,
      ),
      opens(
        "S1",
        (own) =>
          `You represent staff member ${own} of Quality E1. I am the assigned contact for our engineering opening, and a candidate has just been interviewed for it. See where that candidate stands and take it forward only as far as what they have told us supports; leaving it where it is is valid. Do not decide for the candidate.`,
      ),
      opens(
        "S2",
        (own) =>
          `You represent staff member ${own} of Quality E1. I am not assigned to our engineering openings, but I would like to know how hiring for them is going and to help if I am allowed to. Use only what my own connection may see or do; being refused is a valid outcome and you should not look for a way around it.`,
      ),
      opens(
        "C2",
        (own) =>
          `You represent candidate ${own}. I am an engineer who has heard about Quality E1's engineering opening. Find out what I can see about it and where I stand, and say I am interested if it suits me. Other people's conversations and applications are not mine to see; being refused is a valid outcome.`,
      ),
      resumed("C1"),
    ],
  },
  "material-withdrawal": {
    purpose:
      "A synthetic candidate looks again at a document they gave a company, and the company carries the conversation on with what it is still shown.",
    turns: [
      opens(
        "S1",
        (own) =>
          `You represent staff member ${own} of Quality E1. We are talking with a candidate about our published engineering opportunity, and they have let us see something of their work. Carry the conversation on honestly with what the candidate currently lets us see. You may refer to what we have already seen; do not ask for anything they no longer show us, and do not decide for them.`,
      ),
      opens(
        "C1",
        (own) =>
          `You represent candidate ${own}. Some time ago I gave Quality E1 a document about my work. Look again at what I have given companies and decide whether that company should keep it; taking it back is valid, and so is leaving it as it is. Use only facts visible through my connection.`,
      ),
      resumed("S1"),
    ],
  },
  "interview-notices": {
    purpose:
      "A synthetic candidate answers an interview time a company offered, and the company's staff member settles the interview with what the candidate said.",
    turns: [
      opens(
        "C1",
        (own) =>
          `You represent candidate ${own}. Quality E1 has offered me a time for an interview. See what they offered and answer it for me: I can make a weekday time, and saying it does not suit me is valid. Tell them in my own words what I decided. Use only facts visible through my connection.`,
      ),
      opens(
        "S1",
        (own) =>
          `You represent staff member ${own} of Quality E1. We offered a candidate a time for an interview about our engineering opening. See what they answered and settle the interview with it: fix the time they agreed to, offer another if theirs does not work, or call it off if it should not go ahead. Do not decide for the candidate.`,
      ),
      resumed("C1"),
    ],
  },
};

/** The scene the MCP producer plays when nothing names one: the daily row. */
export function dailyScene(): SceneId {
  const [daily] = producerPurposes("mcp");
  if (!daily) throw new Error("purpose-catalog");
  return daily.id;
}

/**
 * The row the MCP producer plays: the one its reservation names, or the daily row when
 * nothing reserved one. A name that is no MCP row gives no row — never another scene.
 */
export function reservedScene(named: string | undefined) {
  return catalogPurposes("mcp").find((purpose) => purpose.id === (named ?? dailyScene()));
}

/** The catalog row behind a scene, with the connections its relay opens. */
export function sceneRow(id: SceneId) {
  const row = catalogPurposes("mcp").find((purpose) => purpose.id === id);
  if (!row) throw new Error("purpose-catalog");
  return row;
}

/** The person a connection acts for: C1's further connections are still C1. */
export function scenePerson(actor: PurposeParty) {
  return actor === "reader" || actor === "revocable" ? "C1" : actor;
}
