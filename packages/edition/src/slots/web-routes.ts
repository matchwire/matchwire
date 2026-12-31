/**
 * One route an EE module adds to the web app's route table.
 *
 * Not a slot: nothing is registered at boot and the registry never holds
 * these. The web app's route table and its client JavaScript are fixed when
 * the app is built, so a route has to be known to the build — one added when
 * the server starts could be rendered on the server and never hydrated in the
 * browser. This package holds the entry's type and nothing else.
 */
export interface WebRouteContribution {
  /**
   * The route's id, unique in the whole table. Required: an id the build had
   * to derive would be the route module's absolute path on the build machine,
   * and ids are shipped to the browser.
   */
  readonly id: string;
  /**
   * The URL pattern, spelt as in the core route table: segments joined by
   * `/`, with no leading slash.
   */
  readonly path: string;
  /** The absolute path of the route module. */
  readonly file: string;
  /**
   * Which signed-in shell the page renders inside. Left out, the route sits
   * outside both, the way a resource route does.
   */
  readonly shell?: "candidate" | "staff";
  /**
   * Declared by a route that reads the request body itself and never as a
   * form: the web app answers `415` to any request body that is not a form,
   * before the route runs, and this route is let through instead. The
   * declaration covers this one route, not the paths beside or under it. Left
   * out, the route is held to the form rule like every other.
   */
  readonly formContentTypeGate?: "exempt";
}
