import { renderToStaticMarkup } from "react-dom/server";
import { createRoutesStub } from "react-router";
import { expect, it } from "vitest";
import { Layout } from "./root";

it.each(["/signin", "/org/signin", "/", "/unknown", "/public/jobs", "/public/jobs/id"])(
  "keeps root noindex independent of descendant meta: %s",
  (path) => {
    const Stub = createRoutesStub([
      {
        id: "root",
        path: "/",
        Component: () => (
          <Layout>
            <div />
          </Layout>
        ),
        children: [{ path: "*", meta: () => [{ title: "child" }], Component: () => null }],
      },
    ]);
    const html = renderToStaticMarkup(<Stub initialEntries={[path]} />);
    expect(html.includes('name="robots" content="noindex"')).toBe(!path.startsWith("/public/jobs"));
  },
);
