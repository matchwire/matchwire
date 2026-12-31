import type { WebNavItemViewer, WebNavSeatDeclaration } from "@matchwire/edition";
import { editionWebNavVisibility } from "./edition-web-nav-functions.server";
import { editionWebNavItems } from "./edition-web-nav-table";

/**
 * Which of the items an EE module added at a seat this viewer is shown, as
 * the ids of their routes, in the module's order: the shell's loader asks once
 * per page and the navigation renders the items whose route is in the answer.
 * A build without a module answers the empty list, from the table as it is.
 *
 * An item without `visible` is shown to every viewer who reaches the seat.
 * One with `visible` is shown when the module's function answers `true` for
 * the viewer's role; the function may answer a promise. An answer that is
 * neither `true` nor `false` throws here, rather than reach the navigation as
 * a truthy object — and a function that throws fails the shell's loader with
 * the same error, as a route module's `load` fails its page.
 *
 * Server code only: the function table it reads is a `.server` module.
 */
export async function visibleEditionNavItems(
  seat: Pick<WebNavSeatDeclaration, "id">,
  viewer: WebNavItemViewer,
): Promise<readonly string[]> {
  const shown: string[] = [];
  for (const item of editionWebNavItems) {
    if (item.seat !== seat.id) continue;
    if (!Object.hasOwn(editionWebNavVisibility, item.route)) {
      shown.push(item.route);
      continue;
    }
    const answer = await editionWebNavVisibility[item.route]?.(viewer);
    if (typeof answer !== "boolean") {
      throw new Error(
        `The \`visible\` of the navigation item for the route "${item.route}" answered neither ` +
          `true nor false (${answer === null ? "null" : typeof answer}) — it returns a boolean, ` +
          "at once or as a promise.",
      );
    }
    if (answer) shown.push(item.route);
  }
  return shown;
}
