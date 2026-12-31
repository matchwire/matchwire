import { describe, expect, it } from "vitest";
import {
  externalPublicationInstantsFromForm,
  publicWebOrigin,
} from "./job-external-publication.server";

describe("the loader view (AC2, AC9)", () => {
  it("the public origin is MW_PUBLIC_WEB_URL when set, else the request's own origin", () => {
    const previous = process.env.MW_PUBLIC_WEB_URL;
    try {
      process.env.MW_PUBLIC_WEB_URL = "https://app.matchwire.example";
      expect(publicWebOrigin(new Request("http://localhost:5173/jobs/x/brief"))).toBe(
        "https://app.matchwire.example",
      );
      process.env.MW_PUBLIC_WEB_URL = "";
      expect(publicWebOrigin(new Request("http://localhost:5173/jobs/x/brief"))).toBe(
        "http://localhost:5173",
      );
    } finally {
      if (previous === undefined) delete process.env.MW_PUBLIC_WEB_URL;
      else process.env.MW_PUBLIC_WEB_URL = previous;
    }
  });
});

describe("the form's calendar dates", () => {
  const form = (fields: Record<string, string>) => {
    const data = new FormData();
    for (const [key, value] of Object.entries(fields)) data.set(key, value);
    return data;
  };

  it.each(["2000-02-29T12:34Z", "2000-02-29T12:34+09:00", "2000-02-29T12:34-04:30"])(
    "preserves a stored minute-precision instant %s",
    (value) => {
      expect(
        externalPublicationInstantsFromForm(
          form({ timeZone: "UTC", originalPublishedAt: value, validThrough: value }),
        ),
      ).toEqual({ originalPublishedAt: value, validThrough: value });
    },
  );

  it.each(["originalPublishedAt", "validThrough"])(
    "rejects an impossible calendar date in %s",
    (field) => {
      const data = form({
        timeZone: "Asia/Tokyo",
        originalPublishedAt: "2027-02-28",
        validThrough: "2027-03-02",
      });
      data.set(field, "2027-02-30");
      expect(externalPublicationInstantsFromForm(data)).toBeNull();
    },
  );

  it("widens the original date to the start of its day and the deadline to the end of its day in the device zone", () => {
    expect(
      externalPublicationInstantsFromForm(
        form({
          timeZone: "Asia/Tokyo",
          originalPublishedAt: "2026-09-01",
          validThrough: "2024-03-31",
        }),
      ),
    ).toEqual({
      originalPublishedAt: "2026-08-31T15:00:00.000Z",
      validThrough: "2024-03-31T14:59:59.999Z",
    });
  });

  it("a stored original date (an ISO instant) passes through unchanged; a missing field, an unknown zone or garbage is null", () => {
    expect(
      externalPublicationInstantsFromForm(
        form({
          timeZone: "UTC",
          originalPublishedAt: "2026-08-31T15:00:00.000000Z",
          validThrough: "2024-03-31",
        }),
      ),
    ).toEqual({
      originalPublishedAt: "2026-08-31T15:00:00.000000Z",
      validThrough: "2024-03-31T23:59:59.999Z",
    });
    expect(
      externalPublicationInstantsFromForm(form({ timeZone: "UTC", validThrough: "2024-03-31" })),
    ).toBeNull();
    expect(
      externalPublicationInstantsFromForm(
        form({
          timeZone: "Mars/Olympus",
          originalPublishedAt: "2026-09-01",
          validThrough: "2024-03-31",
        }),
      ),
    ).toBeNull();
    expect(
      externalPublicationInstantsFromForm(
        form({ timeZone: "UTC", originalPublishedAt: "yesterday", validThrough: "2024-03-31" }),
      ),
    ).toBeNull();
    // An instant without an offset would pass Date.parse but not the choke's gate — refused here, not as a 500.
    expect(
      externalPublicationInstantsFromForm(
        form({
          timeZone: "UTC",
          originalPublishedAt: "2026-08-31T15:00:00",
          validThrough: "2024-03-31",
        }),
      ),
    ).toBeNull();
  });
});
