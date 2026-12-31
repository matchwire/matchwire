// Web Push receive and click handling only. This static worker deliberately has no caching, fetch handler, or
// offline behavior. It is registered only when the user explicitly enables browser notifications.

self.addEventListener("push", (event) => {
  // The payload is the worker-rendered {title, body, url?, tag} JSON
  // (packages/jobs/src/deliver-push.ts). A malformed payload degrades to a
  // generic notification rather than dropping the event.
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = {};
  }
  const title =
    typeof payload.title === "string" && payload.title !== "" ? payload.title : "matchwire";
  const options = {
    body: typeof payload.body === "string" ? payload.body : "",
    // Same-subject notifications collapse browser-side (`<kind>:<subjectRef>`).
    ...(typeof payload.tag === "string" && payload.tag !== "" && { tag: payload.tag }),
    ...(typeof payload.url === "string" && payload.url !== "" && { data: { url: payload.url } }),
    icon: "/icon-192.png",
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = event.notification.data?.url;
  const target = typeof url === "string" && url !== "" ? url : "/";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((windows) => {
      // Focus an existing app tab when one is open; otherwise open one.
      for (const client of windows) {
        if (!("focus" in client)) continue;
        // navigate() rejects for tabs this SW does not control
        // (includeUncontrolled) — degrade to focus-only, never unhandled.
        if (typeof client.navigate === "function") {
          client.navigate(target).catch(() => undefined);
        }
        return client.focus();
      }
      return self.clients.openWindow(target);
    }),
  );
});
