import { expect, test } from "@playwright/test";

test("An unconfigured staff legal notice returns 404 before the session check", async ({
  request,
}) => {
  const response = await request.get("/org/legal-notice");
  expect(response.status()).toBe(404);
});
