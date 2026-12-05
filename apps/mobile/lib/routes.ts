/**
 * Route lists that the root layout needs to know about. Screens are
 * otherwise self-describing, so keep anything layout-aware here rather
 * than inline in _layout.
 */

/** Routes whose trip queries need the browser session or URL parameters. */
export function waitsForBrowserSession(pathname: string): boolean {
  return (
    pathname === "/demo" ||
    pathname === "/notifications" ||
    pathname === "/trips" ||
    pathname.startsWith("/trips/")
  );
}

/**
 * Fullscreen dialogs render their own title-mode header, so the global
 * wordmark bar stays off these routes. Add every new dialog route.
 *
 * The admin user list is deliberately NOT here: it is a browse surface
 * and wears the page chrome, like `/trips`. Its record is a dialog.
 */
export const DIALOG_ROUTES = [
  "/notifications",
  "/profile",
  "/admin/users/detail",
  "/trips/members",
  "/trips/members/new",
  "/trips/members/detail",
  "/trips/invite",
  "/trips/settings",
  "/trips/edit",
  "/trips/events/new",
  "/trips/events/edit",
  "/trips/events/detail",
  "/trips/new",
  "/trips/travel",
  "/trips/travel/detail",
  "/trips/travel/form",
  "/trips/stay/new",
  "/trips/stay/detail",
  "/trips/stay/edit",
  // The ledger and its two dialogs. All three are registered here even
  // though the form and the detail land behind the same door later: the
  // list is what says a route is a dialog, and a dialog the shell does
  // not know wears the app's band above its own title.
  "/trips/settle",
  "/trips/settle/form",
  "/trips/settle/detail",
  // The saved places and their two dialogs. All three are registered here
  // even though the form and the detail land behind the same door later:
  // the list is what says a route is a dialog, and a dialog the shell does
  // not know wears the app's band above its own title.
  "/trips/places",
  "/trips/places/form",
  "/trips/places/detail",
  "/trips/weather",
  "/trips/weather/detail",
  "/terms",
  "/privacy",
  "/sms-terms",
];

/**
 * Routes that take no person chrome, and which band they wear.
 *
 * The landing is read before anyone has signed in, so a bell, an avatar
 * and a clock have nothing to say to them: it keeps the wordmark and
 * the word for the way in. The three auth screens keep the wordmark
 * alone, because the way in is the screen itself.
 */
export const BARE_HEADER_ROUTES: Record<string, "landing" | "bare"> = {
  "/": "landing",
  // The demo opens on the trip, through the landing's invitation band —
  // a stranger's first touch like the landing itself — so it wears the
  // landing's wordmark-plus-sign-in header, never the signed-in app
  // chrome. The demo session installs
  // before the shell paints, but the header is picked by route, not by
  // session, so there is no boot race here.
  "/demo": "landing",
  "/login": "bare",
  "/verify": "bare",
  "/complete-profile": "bare",
  "/support": "landing",
  // The invitation is the only screen a stranger reaches first, and it
  // is deliberately not under /design: the link in the text points here,
  // so the address has to be one that survives the lab being deleted.
  "/invite": "bare",
};
