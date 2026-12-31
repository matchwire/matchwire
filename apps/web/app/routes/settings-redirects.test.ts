import { describe, expect, it } from "vitest";
import { action as connectionsAction, loader as connectionsRedirect } from "./connections";
import { action as consentAction, loader as consentRedirect } from "./consent";
import { action as intentAction, loader as intentRedirect } from "./intent";
import { action as profileDeleteAction, loader as profileDeleteRedirect } from "./profile-delete";
import {
  action as profileSecurityAction,
  loader as profileSecurityRedirect,
} from "./profile-security";
import { action as settingsAction, loader as settingsRedirect } from "./settings";
import {
  action as settingsAvailabilityAction,
  loader as settingsAvailabilityRedirect,
} from "./settings-availability";
import {
  action as settingsConditionsAction,
  loader as settingsConditionsRedirect,
} from "./settings-conditions";
import {
  action as settingsConnectionsAction,
  loader as settingsConnectionsRedirect,
} from "./settings-connections";
import {
  action as settingsNotificationsAction,
  loader as settingsNotificationsRedirect,
} from "./settings-notifications";
import {
  action as settingsPrivacyAction,
  loader as settingsPrivacyRedirect,
} from "./settings-privacy";

/**
 * The retired settings-hub URLs and the legacy standalone deep links redirect
 * permanently to their re-homed pages or into the settings modal
 * (`/?settings=<tab>`), so bookmarks and old notification links keep working.
 * Loader AND action both answer 301 (a stale form post must not 405). The
 * destinations own the candidate gate, so these neutral redirect stubs need
 * no session or database.
 */

const CASES: Array<{
  path: string;
  loader: () => Response;
  action: () => Response;
  target: string;
}> = [
  {
    path: "/settings",
    loader: settingsRedirect,
    action: settingsAction,
    target: "/?settings=account",
  },
  {
    path: "/settings/conditions",
    loader: settingsConditionsRedirect,
    action: settingsConditionsAction,
    target: "/conditions",
  },
  {
    path: "/settings/availability",
    loader: settingsAvailabilityRedirect,
    action: settingsAvailabilityAction,
    target: "/calendar",
  },
  {
    path: "/settings/connections",
    loader: settingsConnectionsRedirect,
    action: settingsConnectionsAction,
    target: "/?settings=connections",
  },
  {
    path: "/settings/notifications",
    loader: settingsNotificationsRedirect,
    action: settingsNotificationsAction,
    target: "/?settings=notifications",
  },
  {
    path: "/settings/privacy",
    loader: settingsPrivacyRedirect,
    action: settingsPrivacyAction,
    target: "/privacy",
  },
  { path: "/intent", loader: intentRedirect, action: intentAction, target: "/conditions" },
  { path: "/consent", loader: consentRedirect, action: consentAction, target: "/privacy" },
  {
    path: "/profile/security",
    loader: profileSecurityRedirect,
    action: profileSecurityAction,
    target: "/?settings=security",
  },
  {
    path: "/profile/delete",
    loader: profileDeleteRedirect,
    action: profileDeleteAction,
    target: "/?settings=data",
  },
  // Not part of the ten-row table: the pre-hub standalone URL, retargeted in
  // ONE hop so it never chains through the retired settings-panel stub.
  {
    path: "/connections",
    loader: connectionsRedirect,
    action: connectionsAction,
    target: "/?settings=connections",
  },
];

describe("301 redirects from legacy URLs to new locations or settings modals", () => {
  for (const { path, loader, action, target } of CASES) {
    it(`${path} → ${target} (301 permanent, loader+action)`, () => {
      for (const answer of [loader(), action()]) {
        expect(answer).toBeInstanceOf(Response);
        expect(answer.status).toBe(301);
        expect(answer.headers.get("location")).toBe(target);
      }
    });
  }

  it("no 301 destination points to another 301 stub", () => {
    const stubPaths = new Set(CASES.map(({ path }) => path));
    for (const { target } of CASES) {
      expect(stubPaths.has(target.split("?")[0] as string)).toBe(false);
    }
  });
});
