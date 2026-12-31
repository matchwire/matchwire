import { readContractBody } from "@/lib/schema-contracts";

// Dereference the canonical contract `$id` URIs under ADR-0065.
// `https://matchwire.dev/schema/<contract>/<major>` — by serving the synced
// snapshot bytes verbatim. Resolution lives in lib/schema-contracts.ts so the
// drift gate (scripts/schema-serving.test.mjs) verifies it directly; this
// handler only wraps it in HTTP. Force-dynamic: the body must come from the
// filesystem at request time, never a build-time prerender of the params.
export const dynamic = "force-dynamic";

// External agents fetch schemas cross-origin; the documents are public by
// definition (their URIs are embedded in every exported document).
const CORS = { "Access-Control-Allow-Origin": "*" } as const;

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ contract: string; major: string }> },
) {
  const { contract, major } = await params;
  const body = readContractBody(contract, major);
  if (body === null) {
    return new Response("Not Found", { status: 404, headers: CORS });
  }
  return new Response(body, {
    status: 200,
    headers: {
      ...CORS,
      "Content-Type": "application/schema+json; charset=utf-8",
      "Cache-Control": "public, max-age=3600",
    },
  });
}
