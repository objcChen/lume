let active;

export function openFamilyNotes(getSession) {
  if (active) return active;
  const root = document.createElement("dialog");
  root.setAttribute("aria-label", "家庭共享");
  Object.assign(root.style, {
    width: "min(1040px, calc(100% - 24px))",
    maxWidth: "none",
    height: "min(820px, calc(100% - 24px))",
    maxHeight: "none",
    border: "1px solid #888",
    borderRadius: "12px",
    padding: "0",
    backgroundColor: "Canvas",
    color: "CanvasText"
  });
  const bar = document.createElement("div");
  Object.assign(bar.style, { display: "flex", justifyContent: "flex-end", padding: "8px" });
  const button = document.createElement("button");
  button.textContent = "返回笔记";
  button.dataset.testid = "family-shared-close";
  bar.append(button);
  const frame = document.createElement("iframe");
  frame.title = "家庭共享笔记";
  frame.dataset.testid = "family-shared-frame";
  frame.referrerPolicy = "no-referrer";
  Object.assign(frame.style, { border: "0", width: "100%", height: "calc(100% - 44px)" });
  const page = new URL("./index.html", import.meta.url);
  let loadingSession = false;
  let editorReady = false;
  const requestClose = () => {
    if (!editorReady) root.close();
    else frame.contentWindow?.postMessage({ type: "family-request-close" }, page.origin);
  };
  button.addEventListener("click", requestClose);
  root.addEventListener("cancel", (event) => {
    event.preventDefault();
    requestClose();
  });

  const receive = async (event) => {
    const child = frame.contentWindow;
    if (
      event.origin !== page.origin ||
      event.source !== child ||
      !child
    ) return;
    const atEditor = () => {
      try {
        return child.location.href === page.href;
      } catch {
        return false;
      }
    };
    if (!atEditor()) return;
    const type = event.data?.type;
    if (type === "family-close") {
      root.close();
      return;
    }
    if (type === "family-ready") editorReady = true;
    if (loadingSession || (type !== "family-ready" && type !== "family-refresh")) return;

    loadingSession = true;
    let session;
    try {
      session = await getSession(type === "family-refresh");
    } catch {
      session = { token: null };
    } finally {
      loadingSession = false;
    }
    if (root.isConnected && atEditor())
      child.postMessage({ type: "family-session", ...session }, page.origin);
  };
  root.addEventListener("close", () => {
    window.removeEventListener("message", receive);
    root.remove();
    active = undefined;
  }, { once: true });
  window.addEventListener("message", receive);
  frame.src = page.href;
  root.append(bar, frame);
  document.body.append(root);
  root.showModal();
  active = () => root.close();
  return active;
}
