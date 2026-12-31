import { generateKeyPairSync } from "node:crypto";
import type { AnyDb } from "@matchwire/db";
import { describe, expect, it } from "vitest";
import { PUBLICATION_DESTINATIONS } from "./publication-deliver";
import {
  createGoogleIndexingDestination,
  GOOGLE_TOKEN_ENDPOINT,
  googleIndexingDestination,
  pacificDayStart,
} from "./publication-destination-google";
import { indexNowDestination } from "./publication-destination-indexnow";

/**
 * Google's destination without a database: its registration, the setup's
 * reading of the credentials and the allowance (handed a database double with
 * no method, so `misconfigured` is decided before today's receipts are read),
 * and the Pacific day. A fire is the integration lane's.
 */

const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const ACCOUNT = {
  type: "service_account",
  client_email: "job-indexing@example-project.iam.gserviceaccount.com",
  private_key: PEM,
  token_uri: GOOGLE_TOKEN_ENDPOINT,
};

const untouchable = {} as AnyDb;
const unreachable = () => {
  throw new Error("setup never fetches");
};

function setup(env: { credentials?: string; quota?: string }) {
  return createGoogleIndexingDestination().setup({
    env: {
      MW_GOOGLE_INDEXING_CREDENTIALS: env.credentials ?? JSON.stringify(ACCOUNT),
      MW_GOOGLE_INDEXING_DAILY_QUOTA: env.quota,
    },
    origin: "https://app.example.com",
    fetch: unreachable,
    db: untouchable,
    now: new Date(),
  });
}

describe("credentials and the token (AC22)", () => {
  it("is registered beside IndexNow", () => {
    expect(PUBLICATION_DESTINATIONS.map((entry) => entry.name)).toEqual([
      "indexnow",
      "google_indexing",
    ]);
    expect(PUBLICATION_DESTINATIONS).toContain(googleIndexingDestination);
    expect(PUBLICATION_DESTINATIONS).toContain(indexNowDestination);
  });

  it.each([
    ["text that is not JSON", "not json"],
    ["a JSON string", '"service_account"'],
    ["another account type", JSON.stringify({ ...ACCOUNT, type: "authorized_user" })],
    ["no client email", JSON.stringify({ ...ACCOUNT, client_email: "" })],
    ["no private key", JSON.stringify({ ...ACCOUNT, private_key: undefined })],
    ["a private key that is not one", JSON.stringify({ ...ACCOUNT, private_key: "-----BEGIN" })],
    [
      "a token address that is not Google's",
      JSON.stringify({ ...ACCOUNT, token_uri: "https://tokens.attacker.example/token" }),
    ],
  ])("is misconfigured with %s: decided before any read or request", async (_, credentials) => {
    expect(await setup({ credentials })).toEqual({ state: "misconfigured" });
  });

  it.each([["0"], ["-1"], ["1.5"], ["many"]])(
    "is misconfigured with the allowance %j",
    async (quota) => {
      expect(await setup({ quota })).toEqual({ state: "misconfigured" });
    },
  );
});

describe("the day's allowance (AC25)", () => {
  it.each([
    // [now, the Pacific day's start] — daylight time, standard time, and the two days the offset changes.
    ["2024-07-01T06:59:59Z", "2024-06-30T07:00:00Z"],
    ["2024-07-01T07:00:00Z", "2024-07-01T07:00:00Z"],
    ["2024-01-15T07:59:59Z", "2024-01-14T08:00:00Z"],
    ["2024-01-15T08:00:00Z", "2024-01-15T08:00:00Z"],
    ["2024-03-10T12:00:00Z", "2024-03-10T08:00:00Z"],
    ["2024-03-11T06:59:59Z", "2024-03-10T08:00:00Z"],
    ["2024-03-11T07:00:00Z", "2024-03-11T07:00:00Z"],
    ["2024-11-03T07:00:00Z", "2024-11-03T07:00:00Z"],
    ["2024-11-04T07:59:59Z", "2024-11-03T07:00:00Z"],
    ["2024-11-04T08:00:00Z", "2024-11-04T08:00:00Z"],
  ])("the Pacific day containing %s began at %s", (at, start) => {
    expect(pacificDayStart(new Date(at)).toISOString()).toBe(new Date(start).toISOString());
  });
});
