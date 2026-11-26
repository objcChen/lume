"""Integrate the family editor with the pinned trial web distribution."""

from hashlib import md5, sha256
from pathlib import Path
import re
import shutil

APP = "assets/app-Dw0t31E3h10M.js"
APP_SHA256 = "a549e148cda74957a4c939520f73d430871fdd2a685d71e731b6ab7f001ba8a4"
SLOT = "p.jsx(D6,{isCollapsed:l,collapse:()=>o&&a(!1)}),"
ENTRY = """
function FamilyShareEntry({collapsed}) {
  const subject = pr(state => state.user?.id);
  const close = ye.useRef();
  ye.useEffect(() => () => close.current?.(), [subject]);
  let trusted = false;
  try {
    const servers = JSON.parse(localStorage.getItem("serverUrls"));
    trusted = location.protocol === "https:" &&
      [servers.AUTH_HOST, servers.API_HOST].every(value => {
        const url = new URL(value);
        return url.protocol === "https:" && url.hostname === location.hostname;
      });
  } catch {}
  if (!subject || !trusted) return null;
  return p.jsx(Se, {
    "data-testid": "family-shared-entry",
    "aria-label": "家庭共享",
    title: "家庭共享",
    children: collapsed ? "共享" : "家庭共享",
    onClick: async () => {
      try {
        const {openFamilyNotes} = await import("/family-notes/host.js");
        if (pr.getState().user?.id !== subject) return;
        close.current = openFamilyNotes(async refresh => {
          const token = await $.tokenManager.getAccessToken(["notesnook.sync"], refresh);
          if (pr.getState().user?.id !== subject) return;
          return {subject, token};
        });
      } catch {
        Vt("error", "无法打开家庭共享。");
      }
    }
  });
}
"""


def stage_family(public: Path, client_dist: Path):
    if not (client_dist / "index.html").is_file():
        raise ValueError("Build the family editor before staging Notesnook.")
    app = public / APP
    original = app.read_text()
    patched = "p.jsx(FamilyShareEntry,{collapsed:l}),"
    if patched in original:
        if ENTRY not in original:
            raise ValueError("Unexpected family entry in staged release.")
        bundle = original
    else:
        if sha256(original.encode()).hexdigest() != APP_SHA256 or original.count(SLOT) != 1:
            raise ValueError("Unexpected Notesnook sidebar release.")
        bundle = original.replace(SLOT, SLOT + patched, 1)
        bundle = bundle.replace("function D6(", ENTRY + "function D6(", 1)

    worker = public / "service-worker.js"
    current_worker = worker.read_text()
    guard = 'e.pathname.startsWith("/_")'
    paths = '||e.pathname.startsWith("/family-notes/")||e.pathname.startsWith("/family-api/")'
    if guard + paths not in current_worker:
        if current_worker.count(guard) != 1:
            raise ValueError("Unexpected Notesnook app-shell navigation rule.")
        current_worker = current_worker.replace(guard, guard + paths, 1)
    current_worker, found = re.subn(
        rf'"revision":(?:null|"[0-9a-f]+"),"url":"{re.escape(APP)}"',
        f'"revision":"{md5(bundle.encode()).hexdigest()}","url":"{APP}"',
        current_worker,
    )
    if found != 1:
        raise ValueError("Missing Notesnook application precache record.")

    target = public / "family-notes"
    shutil.copytree(client_dist, target, dirs_exist_ok=True)
    shutil.copyfile(Path(__file__).with_name("family-host.js"), target / "host.js")
    app.write_text(bundle)
    worker.write_text(current_worker)
