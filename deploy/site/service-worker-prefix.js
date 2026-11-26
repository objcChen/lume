// Serve release pages and packages directly, including navigations on the old PWA scope.
self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname === "/" || url.pathname === "/download" ||
      url.pathname.startsWith("/download/") || url.pathname.startsWith("/downloads/")) {
    event.stopImmediatePropagation();
    event.respondWith(fetch(event.request));
  }
});
