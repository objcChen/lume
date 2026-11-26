import { Editor, Extension } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { Plugin } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { ySyncPluginKey } from "y-prosemirror";
import { SharedNotes } from "./engine.js";
import { readSessionMessage } from "./session.js";
import "./style.css";

const SharedNoteSize = Extension.create({
  name: "sharedNoteSize",
  addProseMirrorPlugins() {
    const encoder = new TextEncoder();
    const size = (note) => encoder.encode(JSON.stringify(note.toJSON())).length;
    return [new Plugin({
      filterTransaction(transaction, state) {
        if (!transaction.docChanged || transaction.getMeta(ySyncPluginKey)) return true;
        const next = size(transaction.doc);
        if (next < 100 * 1024 || next < size(state.doc)) return true;
        inform("共享笔记最多支持约 100 KB 的正文，请分到另一篇笔记。");
        return false;
      }
    })];
  }
});

const byId = (id) => document.getElementById(id);
const testId = (name) => document.querySelector(`[data-testid="family-${name}"]`);
const main = document.querySelector("main");
const writing = byId("writing");
const empty = byId("empty");
const status = testId("status");
const titleInput = testId("title");
const create = testId("create");
const joinMenu = testId("join-menu");
const shareMenu = testId("share-menu");
const joinForm = byId("join-form");
const sharePanel = byId("sharing");
const member = testId("member");
const inviteCode = testId("invite-code");
const noteList = testId("note-list");
const account = testId("account");
const accountPanel = account.closest("details");
const formatting = byId("formatting");
const nativeHost = window.parent === window ? window.ReactNativeWebView : undefined;
const browserHost = window.parent !== window ? window.parent : undefined;
let user;
let active;
let messageTimeout;

const statuses = {
  synced: "已同步",
  syncing: "正在同步…",
  offline: "离线，重连后同步",
  forbidden: "共享权限已被移除",
  error: "同步暂时不可用",
  "local-error": "无法保存到此设备",
  "signed-out": "请重新登录 Notesnook"
};

async function closeEditor() {
  try {
    await leaveNote();
    await user?.client.close();
    sendHost("family-close");
  } catch {
    inform("笔记尚未保存到设备，请保留此页面。");
  }
}

function sendHost(type) {
  const message = { type };
  if (nativeHost) nativeHost.postMessage(JSON.stringify(message));
  else browserHost?.postMessage(message, location.origin);
}

function inform(content) {
  const message = byId("message");
  clearTimeout(messageTimeout);
  message.textContent = content;
  message.hidden = !content;
  if (content) messageTimeout = setTimeout(() => inform(""), 6000);
}

function describe(error) {
  if (error.status === 401) return "请重新登录 Notesnook。";
  if (error.status === 403 || error.status === 404) return "当前账号没有这篇笔记的访问权限。";
  if (error instanceof TypeError || !navigator.onLine) return "暂时无法连接。请联网后重试。";
  return "操作未完成。请检查输入后重试。";
}

function togglePanel(button, panel, show) {
  panel.hidden = !show;
  button.setAttribute("aria-expanded", String(show));
}

function clearSharing() {
  togglePanel(shareMenu, sharePanel, false);
  byId("invitation").hidden = true;
  inviteCode.value = "";
  member.value = "";
}

function updateStatus() {
  if (!active) return;
  const { session, editor } = active;
  const editable = session.role !== "viewer" &&
    !["forbidden", "signed-out", "local-error"].includes(session.status);
  const blocked = ["forbidden", "signed-out"].includes(session.status);
  status.dataset.status = session.status;
  const message = statuses[session.status] ?? "正在连接…";
  status.textContent = session.role === "viewer" && !blocked ? `只读 · ${message}` : message;
  titleInput.readOnly = !editable;
  titleInput.hidden = blocked;
  byId("body").hidden = blocked;
  if (editor.isEditable !== editable) editor.setEditable(editable, false);
  editor.view.dom.setAttribute("aria-readonly", String(!editable));
  formatting.hidden = !editable;
  shareMenu.hidden = session.role !== "owner" || blocked;
  if (shareMenu.hidden && !sharePanel.hidden) clearSharing();
  if (session.status === "forbidden") void refreshList(user).catch(() => {});
}

function updateTitleButton(id, title) {
  const button = noteList.querySelector(`[data-document="${id}"]`);
  if (button) button.textContent = title || "未命名笔记";
}

function renderList(state, documents) {
  const items = documents.map(({ id, hasKey }) => {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.document = id;
    button.textContent = state.titles.get(id) || (hasKey ? "共享笔记" : "等待邀请口令");
    if (active?.session.id === id) button.setAttribute("aria-current", "true");
    button.onclick = () => run(async (current) => {
      if (!hasKey) {
        togglePanel(joinMenu, joinForm, true);
        testId("join-code").focus();
        return;
      }
      if (active?.session.id !== id) await openSession(current, await current.client.open(id));
    });
    return button;
  });
  noteList.replaceChildren(...items);
  empty.firstElementChild.textContent = documents.length ?
    "选择一篇共享笔记" : "新建一篇笔记，或用邀请口令加入。";
}

async function refreshList(state) {
  if (!state) return;
  const revision = ++state.listRevision;
  const documents = await state.client.list();
  if (state !== user || revision !== state.listRevision) return;
  renderList(state, documents);
  if (!state.client.readTitle) return;
  for (const { id, hasKey } of documents) {
    if (!hasKey || state.titles.has(id)) continue;
    void state.client.readTitle(id).then((title) => {
      if (state === user && revision === state.listRevision && !state.titles.has(id)) {
        state.titles.set(id, title);
        updateTitleButton(id, title);
      }
    }).catch(() => {});
  }
}

function leaveNote() {
  if (!active) return;
  const { editor, session, unsubscribe, titleChanged } = active;
  active = undefined;
  unsubscribe();
  session.doc.getText("title").unobserve(titleChanged);
  editor.destroy();
  noteList.querySelector('[aria-current="true"]')?.removeAttribute("aria-current");
  titleInput.value = "";
  clearSharing();
  writing.hidden = true;
  empty.hidden = false;
  delete main.dataset.open;
  return session.close();
}

async function openSession(state, session) {
  if (state !== user || active?.session === session) return;
  await leaveNote();
  if (state !== user) return;
  clearSharing();
  const title = session.doc.getText("title");
  const titleChanged = () => {
    const text = title.toString();
    if (titleInput.value !== text) titleInput.value = text;
    state.titles.set(session.id, text);
    updateTitleButton(session.id, text);
  };
  const editor = new Editor({
    element: byId("body"),
    extensions: [
      StarterKit.configure({ history: false }),
      SharedNoteSize,
      Collaboration.configure({ document: session.doc, field: "body" })
    ],
    editorProps: {
      attributes: {
        "data-testid": "family-body",
        "aria-label": "笔记正文",
        "aria-multiline": "true",
        role: "textbox"
      }
    }
  });
  active = { session, editor, unsubscribe: session.subscribe(updateStatus), titleChanged };
  title.observe(titleChanged);
  titleChanged();
  noteList.querySelector(`[data-document="${session.id}"]`)?.setAttribute("aria-current", "true");
  updateStatus();
  empty.hidden = true;
  writing.hidden = false;
  main.dataset.open = "true";
}

function run(action) {
  const state = user;
  if (!state || state.busy) return;
  state.busy = true;
  return (async () => {
    try {
      await action(state);
    } catch (error) {
      if (state === user) inform(describe(error));
    } finally {
      state.busy = false;
    }
  })();
}

function refreshToken(state) {
  if (state !== user) return null;
  if (!state.refresh) {
    state.refresh = new Promise((resolve) => {
      const deadline = setTimeout(() => complete(null), 6000);
      function complete(token) {
        clearTimeout(deadline);
        state.refresh = undefined;
        state.completeRefresh = undefined;
        resolve(token);
      }
      state.completeRefresh = complete;
      sendHost("family-refresh");
    });
  }
  return state.refresh;
}

function reset(state) {
  if (state) {
    state.token = null;
    state.completeRefresh?.(null);
    clearInterval(state.listTimer);
  }
  void leaveNote()?.catch(() => {});
  void state?.client.close().catch(() => {});
  inform("");
  clearSharing();
  testId("join-code").value = "";
  togglePanel(joinMenu, joinForm, false);
  account.value = "";
  accountPanel.open = false;
  accountPanel.hidden = true;
  noteList.replaceChildren();
  create.disabled = true;
  joinMenu.disabled = true;
  empty.firstElementChild.textContent = "请先登录 Notesnook";
}

function establish(message) {
  if (message.subject && user?.subject === message.subject) {
    user.token = message.token;
    user.completeRefresh?.(message.token);
    return;
  }
  const previous = user;
  user = undefined;
  reset(previous);
  if (!message.subject) return;
  const state = {
    subject: message.subject,
    token: message.token,
    titles: new Map(),
    listRevision: 0
  };
  try {
    state.client = new SharedNotes({
      accountId: state.subject,
      getAccessToken: (refresh) => refresh ? refreshToken(state) : state.token
    });
  } catch {
    inform("无法连接家庭共享笔记。");
    return;
  }
  user = state;
  account.value = state.subject;
  accountPanel.hidden = false;
  create.disabled = false;
  joinMenu.disabled = false;
  const load = () => refreshList(state);
  state.listTimer = setInterval(() => void load().catch(() => {}), 8000);
  void load().catch((error) => {
    if (state === user) inform(describe(error));
  });
}

titleInput.addEventListener("input", () => {
  if (!active || titleInput.readOnly) return;
  const title = active.session.doc.getText("title");
  const oldTitle = title.toString();
  const updated = titleInput.value;
  if (oldTitle === updated) return;
  let start = 0;
  let oldEnd = oldTitle.length;
  let newEnd = updated.length;
  while (start < oldEnd && start < newEnd && oldTitle[start] === updated[start]) start++;
  while (oldEnd > start && newEnd > start && oldTitle[oldEnd - 1] === updated[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  if (start > 0 && /[\uD800-\uDBFF]/.test(oldTitle[start - 1])) start--;
  if (oldEnd > 0 && /[\uD800-\uDBFF]/.test(oldTitle[oldEnd - 1])) oldEnd++;
  if (newEnd > 0 && /[\uD800-\uDBFF]/.test(updated[newEnd - 1])) newEnd++;
  active.session.doc.transact(() => {
    if (oldEnd > start) title.delete(start, oldEnd - start);
    if (newEnd > start) title.insert(start, updated.slice(start, newEnd));
  });
});

formatting.addEventListener("pointerdown", (event) => {
  if (event.target.closest("button")) event.preventDefault();
});
formatting.addEventListener("click", (event) => {
  const action = event.target.closest("button")?.dataset.format;
  if (action && active?.editor.isEditable) active.editor.chain().focus()[action]().run();
});

create.onclick = () => run(async (state) => {
  await openSession(state, await state.client.create());
  await refreshList(state);
  if (state === user && active) {
    titleInput.focus();
    titleInput.select();
  }
});
joinMenu.onclick = () => {
  togglePanel(joinMenu, joinForm, joinForm.hidden);
  if (!joinForm.hidden) testId("join-code").focus();
};
joinForm.onsubmit = (event) => {
  event.preventDefault();
  const input = testId("join-code");
  const code = input.value;
  void run(async (state) => {
    await openSession(state, await state.client.acceptInvite(code));
    if (state !== user) return;
    input.value = "";
    togglePanel(joinMenu, joinForm, false);
    await refreshList(state);
  });
};
shareMenu.onclick = () => {
  togglePanel(shareMenu, sharePanel, sharePanel.hidden);
  if (!sharePanel.hidden) member.focus();
  else clearSharing();
};
byId("share-form").onsubmit = (event) => {
  event.preventDefault();
  const session = active?.session;
  if (!session) return;
  const subject = member.value.trim();
  const role = byId("member-role").value;
  byId("invitation").hidden = true;
  inviteCode.value = "";
  void run(async (state) => {
    const code = await state.client.invite(session.id, subject, role);
    if (state !== user || session !== active?.session || sharePanel.hidden) return;
    inviteCode.value = code;
    byId("invitation").hidden = false;
    inviteCode.select();
  });
};
byId("revoke").onclick = () => {
  const session = active?.session;
  const subject = member.value.trim();
  if (!session || !subject || !window.confirm("移除此家庭成员对这篇笔记的访问权限？")) return;
  void run(async (state) => {
    await state.client.revoke(session.id, subject);
    if (state !== user) return;
    clearSharing();
    inform("已移除共享权限。");
  });
};

function copy(input, done) {
  if (!input.value) return;
  input.select();
  void navigator.clipboard?.writeText(input.value).then(() => inform(done)).catch(() => {
    inform("已选中，请手动复制。");
  });
}
byId("copy-account").onclick = () => copy(account, "已复制账号 ID。");
byId("copy-invite").onclick = () => copy(inviteCode, "已复制邀请口令。请只发给受邀成员。");
byId("back").onclick = () => run(async (state) => {
  await leaveNote();
  await refreshList(state);
});
byId("close").onclick = closeEditor;

if (nativeHost || browserHost) {
  window.addEventListener("message", (event) => {
    if (
      event.origin === location.origin &&
      event.source === (browserHost ?? null) &&
      event.data?.type === "family-request-close"
    ) {
      void closeEditor();
      return;
    }
    const message = readSessionMessage(event, location.origin, browserHost ?? null);
    if (message) establish(message);
  });
  sendHost("family-ready");
} else {
  empty.firstElementChild.textContent = "请从 Notesnook 打开「家庭共享」。";
  byId("close").hidden = true;
}
