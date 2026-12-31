import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX();
const llmsOrigin = "https://app.matchwire.ai";

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  // Next writes no list of the modules it bundles, so the `build` script
  // reads them from browser source maps: it sets this variable for `next
  // build`, and its last step, `scripts/third-party-notices.mts`, writes the
  // notices of the third-party code from the sources the maps name and then
  // deletes every map and every comment that names one (ADR-0276). A `next
  // build` started any other way writes no browser map, so none is published
  // by a build that skips that step.
  productionBrowserSourceMaps: process.env.MW_DOCS_NOTICES_SOURCE_MAPS === "1",
  // Each setting by which Next writes instruction files for a coding agent,
  // stops a command to instruct one, or opens an endpoint for one to connect
  // to, is switched off here (ADR-0236); `scripts/agent-surfaces.test.mts`
  // counts the settings that name an agent or MCP out of Next's own config
  // schema. `next dev` otherwise writes an AGENTS.md + CLAUDE.md pair into
  // this app whenever it detects a coding agent; agents would load it as a
  // second instruction source beside the repository root AGENTS.md.
  agentRules: false,
  experimental: {
    globalNotFound: true,
    // Under a coding agent, `next build` and the development server otherwise
    // exit 1 while the installed Next has an advisory, every other run, and
    // print text telling the agent what to run and what to ask its user.
    agentUpgrade: false,
    // Off by default; written so a changed default cannot add managed
    // instructions to an AGENTS.md here.
    agentFeedback: false,
    // The development server otherwise answers MCP at `/_next/mcp`, with no
    // authentication and on every address it listens on, and keeps a log
    // file under `.next/dev/logs` for an agent to read. Nothing in this
    // repository connects to it; the MCP servers an agent uses in
    // development are the ones `.mcp.json` lists.
    mcpServer: false,
    // The server writes nothing to disk to answer a request (ADR-0256). Next
    // otherwise copies every page it serves or renders into
    // `.next/server/route-cache` under the path it was asked for, and writes
    // that path to stderr when the name cannot be a file.
    isrFlushToDisk: false,
  },
  // No page uses image optimisation, so `/_next/image` fetches nothing: left
  // on, it asks this server again for whatever `url` names and logs the miss.
  images: { unoptimized: true },
  ...(process.env.MW_DOCS_TURBOPACK_ROOT
    ? { turbopack: { root: process.env.MW_DOCS_TURBOPACK_ROOT } }
    : {}),
  async rewrites() {
    return [
      { source: "/", destination: "/en" },
      { source: "/docs/:path*", destination: "/en/docs/:path*" },
    ];
  },
  // The llms.txt convention looks at an origin's root. The corpus is
  // generated once and served by the product app (ADR-0042); the docs origin
  // sends readers there instead of holding a second copy that could drift.
  async redirects() {
    return [
      { source: "/llms.txt", destination: `${llmsOrigin}/llms.txt`, permanent: true },
      { source: "/llms-full.txt", destination: `${llmsOrigin}/llms-full.txt`, permanent: true },
    ];
  },
};

export default withMDX(config);
