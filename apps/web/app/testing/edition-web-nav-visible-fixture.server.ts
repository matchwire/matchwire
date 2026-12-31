import type { WebNavItemVisible } from "@matchwire/edition";

/**
 * The `visible` the fake navigation item points at: the item is shown to
 * administrators and to no one else.
 */
const visible: WebNavItemVisible = ({ isAdmin }) => isAdmin;

export default visible;
