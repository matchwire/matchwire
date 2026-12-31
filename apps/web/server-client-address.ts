import { clientAddress, clientAddressRule } from "@matchwire/cache/client-address";
import type { NextFunction, Request, Response } from "express";

/**
 * Decides once, at the door, which address a request came from, and leaves
 * that one address as the whole of `X-Forwarded-For`. The auth library and org
 * signup read that header, some of them on a request the app built from this
 * one, and none of them can tell a proxy's entry from one the sender wrote. A
 * request without a known address loses the header.
 *
 * Express's own `trust proxy` stays off here: the framework's request handler
 * reads that setting too and would then take the app's own URL from
 * `X-Forwarded-Host` and `X-Forwarded-Proto`.
 *
 * Making the middleware reads the setting, so a `MW_TRUST_PROXY` nobody can
 * read stops the server before it listens. `react-router dev` does not run
 * this server.
 */
export function oneClientAddress(env: NodeJS.ProcessEnv = process.env) {
  const rule = clientAddressRule(env);
  return (req: Request, _res: Response, next: NextFunction): void => {
    const address = clientAddress(req, rule);
    if (address === null) delete req.headers["x-forwarded-for"];
    else req.headers["x-forwarded-for"] = address;
    next();
  };
}
