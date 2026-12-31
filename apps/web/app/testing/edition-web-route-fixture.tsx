/**
 * The route module the fake web bundle points at
 * (edition-web-routes-fixture.mjs): a page with a loader, so a build that
 * joins it has both a server half and a client half to place.
 */
export function loader(): { readonly name: string } {
  return { name: "test-ee-route" };
}

export default function TestEeRoute({ loaderData }: { loaderData: { readonly name: string } }) {
  return <p data-testid="test-ee-route">{loaderData.name}</p>;
}
