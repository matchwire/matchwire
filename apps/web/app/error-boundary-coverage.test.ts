import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/** Faces a boundary draws beside the shared content, each seating the resident itself. */
const OWN_FACES: Record<string, number> = {
  "root.tsx": 0,
  "layouts/staff-shell.tsx": 0,
  "layouts/candidate-shell.tsx": 0,
  // The right pane's boundary: the reply's face and its Banner live in the pane it replaces.
  "routes/message-thread.tsx": 0,
  // The 410 closed face and the 404 face inside the public chrome.
  "routes/public-job.tsx": 2,
};

const ERROR_BOUNDARY_EXPORT =
  /^export (?:(?:async )?(?:function|class|const|let|var) ErrorBoundary(?=[\s(<=:{])|\{(?:[^}]*?(?:\bas\s+|,\s*)|\s*)ErrorBoundary\s*[,}])/m;
const SHARED_CONTENT = /<RouteErrorContent[\s/>]/g;
const RESIDENT = /<ForgetLostFaceSend[\s/>]/g;
const META_READS_ERROR = /^export function meta\(\s*\{[^}]*\berror\b[^}]*\}/m;

/** What a module's source says about its boundary — the walk's whole instrument. */
export function boundarySeats(source: string): {
  boundary: boolean;
  shared: number;
  residents: number;
  titled: boolean;
} {
  return {
    boundary: ERROR_BOUNDARY_EXPORT.test(source),
    shared: source.match(SHARED_CONTENT)?.length ?? 0,
    residents: source.match(RESIDENT)?.length ?? 0,
    titled: META_READS_ERROR.test(source),
  };
}

/** The verdicts for one module against its entry (or none). Empty = consistent. */
export function judge(file: string, source: string, ownFaces: number | undefined): string[] {
  const seats = boundarySeats(source);
  if (!seats.boundary) {
    return ownFaces === undefined ? [] : [`${file} is listed but exports no ErrorBoundary`];
  }
  if (ownFaces === undefined) {
    return [
      `${file} exports an ErrorBoundary but is unlisted — add it to OWN_FACES and seat ForgetLostFaceSend in every face it draws`,
    ];
  }
  const problems: string[] = [];
  if (seats.shared === 0) problems.push(`${file} draws no RouteErrorContent`);
  if (seats.residents !== ownFaces) {
    problems.push(
      `${file} lists ${ownFaces} faces of its own but seats ForgetLostFaceSend ${seats.residents} times`,
    );
  }
  if (!seats.titled) {
    problems.push(`${file} exports an ErrorBoundary beside no \`meta\` that reads \`error\``);
  }
  return problems;
}

const appDir = dirname(fileURLToPath(import.meta.url));

function modulesOnDisk(dir = appDir): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return modulesOnDisk(path);
      return /\.tsx?$/.test(entry.name) && !/\.test\./.test(entry.name)
        ? [relative(appDir, path).split("\\").join("/")]
        : [];
    })
    .sort();
}

describe("every face a route boundary draws forgets the page's cut-off send", () => {
  const sources = new Map(modulesOnDisk().map((f) => [f, readFileSync(join(appDir, f), "utf8")]));

  it("the modules that export an ErrorBoundary are exactly the listed ones", () => {
    const exporting = [...sources].filter(([, s]) => boundarySeats(s).boundary).map(([f]) => f);
    expect(exporting).toEqual(Object.keys(OWN_FACES).sort());
  });

  it("each listed boundary draws the shared content and seats the resident in its own faces", () => {
    const problems = [...sources].flatMap(([f, s]) => judge(f, s, OWN_FACES[f]));
    expect(problems).toEqual([]);
    for (const file of Object.keys(OWN_FACES)) expect(sources.has(file), file).toBe(true);
  });

  it("the shared content seats the resident once", () => {
    const shared = sources.get("components/shell/route-error.tsx") ?? "";
    expect(boundarySeats(shared).residents).toBe(1);
  });
});

describe("the walk's spellings (plant a hit, watch it fire)", () => {
  const shared = "return <RouteErrorContent error={error} />;";
  const titled = "export function meta({ loaderData, error }: Route.MetaArgs) { return []; }\n";

  it("reads the function, the const and the re-export spellings, and no look-alike", () => {
    for (const source of [
      "export function ErrorBoundary({ error }: Props) {}",
      "export const ErrorBoundary = () => null;",
      "export class ErrorBoundary extends Component {}",
      "export { Screen as ErrorBoundary };",
      'export { ErrorBoundary } from "./screen";',
      "export { loader, ErrorBoundary };",
    ]) {
      expect(boundarySeats(source).boundary, source).toBe(true);
    }
    for (const source of [
      "export function ErrorBoundaryFrame() {}",
      "export class ErrorBoundaryFrame extends Component {}",
      "function ErrorBoundary() {}",
      "  export function ErrorBoundary() {} // nested, not a module export",
      "export { ErrorBoundaryFrame };",
    ]) {
      expect(boundarySeats(source).boundary, source).toBe(false);
    }
  });

  it("an unlisted boundary fires, and so does a listed module that exports none", () => {
    const source = `${titled}export function ErrorBoundary() { ${shared} }`;
    expect(judge("routes/new.tsx", source, undefined)).toHaveLength(1);
    expect(judge("routes/new.tsx", source, 0)).toEqual([]);
    expect(judge("routes/gone.tsx", "export default function Page() {}", 0)).toHaveLength(1);
    expect(judge("routes/plain.tsx", "export default function Page() {}", undefined)).toEqual([]);
  });

  it("a face of its own without the resident fires, and a boundary that draws no shared content fires", () => {
    const own = `${titled}export function ErrorBoundary() { if (gone) return <Closed />; ${shared} }`;
    expect(judge("routes/x.tsx", own, 1)).toHaveLength(1);
    expect(
      judge("routes/x.tsx", own.replace("<Closed />", "<><ForgetLostFaceSend /><Closed /></>"), 1),
    ).toEqual([]);
    expect(
      judge("routes/x.tsx", `${titled}export function ErrorBoundary() { return <p />; }`, 0),
    ).toEqual(["routes/x.tsx draws no RouteErrorContent"]);
  });

  it("a boundary beside no `meta`, or beside one that never reads `error`, fires", () => {
    const boundary = `export function ErrorBoundary() { ${shared} }`;
    const untitled = "routes/x.tsx exports an ErrorBoundary beside no `meta` that reads `error`";
    expect(judge("routes/x.tsx", boundary, 0)).toEqual([untitled]);
    for (const meta of [
      "export function meta({ loaderData }: Route.MetaArgs) { return []; }",
      "export function meta() { return [{ title: error }]; }",
      "function meta({ error }: Route.MetaArgs) { return []; }",
      "export function metadata({ error }: Args) { return []; }",
    ]) {
      expect(judge("routes/x.tsx", `${meta}\n${boundary}`, 0), meta).toEqual([untitled]);
    }
    for (const meta of [
      titled,
      "export function meta({ error }: Route.MetaArgs) { return []; }",
      "export function meta({\n  loaderData,\n  error,\n  matches,\n}: Route.MetaArgs) { return []; }",
    ]) {
      expect(judge("routes/x.tsx", `${meta}\n${boundary}`, 0), meta).toEqual([]);
    }
  });
});
