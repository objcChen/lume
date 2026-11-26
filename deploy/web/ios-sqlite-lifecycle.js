// Safari may keep a navigated page in its back/forward cache with exclusive OPFS
// handles still open. Release the SQLite workers, then re-open the database when
// WebKit restores the suspended page. Keyboard/app switching does not fire pagehide.
const iosWebKit = /iP(?:ad|hone|od)/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
if (iosWebKit) {
  window.addEventListener("pageshow", (event) => {
    if (event.persisted) window.location.reload();
  });
}
function RM(options) {
  const worker = new Worker("/assets/sqlite.worker-C_Wvl2Al.js", {
    type: "module",
    name: options?.name
  });
  if (iosWebKit) {
    window.addEventListener("pagehide", () => worker.terminate(), { once: true });
  }
  return worker;
}
