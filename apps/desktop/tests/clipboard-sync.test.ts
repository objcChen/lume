import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const electron = vi.hoisted(() => ({
  app: { getPath: vi.fn() },
  clipboard: {
    readText: vi.fn(),
    writeText: vi.fn(),
    readImage: vi.fn(() => ({
      isEmpty: () => true,
      toPNG: () => Buffer.alloc(0)
    }))
  },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() },
  globalShortcut: { register: vi.fn(() => true), unregister: vi.fn() },
  Notification: { isSupported: () => false },
  safeStorage: {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => "test",
    encryptString: (s: string) => Buffer.from(s),
    decryptString: (b: Buffer) => b.toString()
  }
}));
vi.mock("electron", () => electron);

const token = "lcb_" + "a".repeat(43);
const fetch = vi.fn<typeof globalThis.fetch>();
let profile: string;
let sync: typeof import("../src/utils/clipboard-sync");

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  fetch.mockReset();
  profile = mkdtempSync(join(tmpdir(), "lume-clipboard-test-"));
  electron.app.getPath.mockReturnValue(profile);
  vi.stubGlobal("fetch", fetch);
  sync = await import("../src/utils/clipboard-sync");
  sync.setClipboardAccount("one");
});

afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(profile, { recursive: true, force: true });
});

test("enabling on a second device preserves the first device's token", async () => {
  fetch.mockResolvedValue(new Response(null, { status: 412 }));
  await expect(sync.manageClipboard("one", "jwt", "create")).rejects.toThrow(
    "已有凭证"
  );
  expect(fetch).toHaveBeenCalledWith(
    expect.stringMatching(/\/token$/),
    expect.objectContaining({
      method: "POST",
      headers: { Authorization: "Bearer jwt", "If-None-Match": "*" }
    })
  );
  expect(sync.clipboardEnabled()).toBe(false);
});

test("a token from the system clipboard is bound to the active account before persisting", async () => {
  electron.clipboard.readText.mockReturnValue(token);
  fetch.mockResolvedValueOnce(new Response(null, { status: 403 }));
  await expect(sync.manageClipboard("one", "jwt", "import")).rejects.toThrow(
    "不匹配"
  );
  expect(sync.clipboardEnabled()).toBe(false);
  fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await sync.manageClipboard("one", "jwt", "import");
  expect(fetch).toHaveBeenLastCalledWith(
    expect.stringMatching(/\/token$/),
    expect.objectContaining({
      method: "HEAD",
      headers: { Authorization: "Bearer jwt", "X-Clipboard-Token": token }
    })
  );
  expect(sync.clipboardEnabled()).toBe(true);
  vi.resetModules();
  const reopened = await import("../src/utils/clipboard-sync");
  reopened.setClipboardAccount("one");
  expect(reopened.clipboardEnabled()).toBe(true);
  reopened.setClipboardAccount("two");
  reopened.setClipboardAccount("one");
  expect(reopened.clipboardEnabled()).toBe(false);
});

test("switching accounts during a pull never writes the former account's content", async () => {
  fetch.mockResolvedValueOnce(Response.json({ token }));
  await sync.manageClipboard("one", "jwt", "create");
  let resolve!: (r: Response) => void;
  fetch.mockImplementationOnce(
    () =>
      new Promise<Response>((done) => {
        resolve = done;
      })
  );
  const pull = sync.transferClipboard("pull");
  sync.setClipboardAccount("two");
  resolve(
    Response.json({
      content: "private",
      deviceName: "Mac",
      updatedAt: new Date().toISOString()
    })
  );
  await pull;
  expect(electron.clipboard.writeText).not.toHaveBeenCalled();
  expect(sync.clipboardEnabled()).toBe(false);
});

test("empty and oversize pushes preserve the cloud slot and empty pulls preserve local text", async () => {
  fetch.mockResolvedValueOnce(Response.json({ token }));
  await sync.manageClipboard("one", "jwt", "create");
  fetch.mockClear();
  for (const value of ["", "文".repeat(21846), "bad\0text"]) {
    electron.clipboard.readText.mockReturnValue(value);
    await sync.transferClipboard("push");
  }
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(new Response(null, { status: 204 }));
  await sync.transferClipboard("pull");
  expect(electron.clipboard.writeText).not.toHaveBeenCalled();
});

test("upload uses only the user-selected file and sends its raw bytes", async () => {
  fetch.mockResolvedValueOnce(Response.json({ token }));
  await sync.manageClipboard("one", "jwt", "create");
  const path = join(profile, "示例 视频.mp4");
  writeFileSync(path, Buffer.from([0, 1, 255]));
  electron.dialog.showOpenDialog.mockResolvedValue({
    canceled: false,
    filePaths: [path]
  });
  fetch.mockImplementationOnce(async (url, init) => {
    const u = new URL(String(url));
    expect(u.pathname).toMatch(/clipboard\/file$/);
    expect(u.searchParams.get("name")).toBe("示例 视频.mp4");
    expect(init?.headers).toMatchObject({ "Content-Type": "video/mp4" });
    expect(Buffer.from(await (init?.body as Blob).arrayBuffer())).toEqual(
      Buffer.from([0, 1, 255])
    );
    return Response.json({});
  });
  expect(await sync.runClipboardAction("upload")).toContain("已上传");
});

test("file pull pins the revision and leaves an existing destination intact on incomplete download", async () => {
  fetch.mockResolvedValueOnce(Response.json({ token }));
  await sync.manageClipboard("one", "jwt", "create");
  const path = join(profile, "existing.bin");
  writeFileSync(path, "previous");
  electron.dialog.showSaveDialog.mockResolvedValue({
    canceled: false,
    filePath: path
  });
  const record = {
    kind: "file",
    revision: 7,
    name: "data.bin",
    mimeType: "application/octet-stream",
    size: 7,
    deviceName: "手机",
    updatedAt: new Date().toISOString()
  };
  fetch.mockResolvedValueOnce(Response.json(record));
  fetch.mockResolvedValueOnce(
    Response.json({ url: "https://file.objchen.cn/files/test" })
  );
  fetch.mockResolvedValueOnce(new Response("short"));
  await expect(sync.runClipboardAction("pull")).rejects.toThrow();
  expect(fetch.mock.calls.at(-2)?.[0]).toMatch(/file\?revision=7$/);
  expect(fetch.mock.calls.at(-1)?.[1]?.headers).toEqual({
    "User-Agent": "Lume-Clipboard/1.0"
  });
  expect(readFileSync(path, "utf8")).toBe("previous");
  expect(electron.clipboard.writeText).not.toHaveBeenCalled();
});

test("a screenshot is pushed as a PNG without a file dialog", async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]);
  fetch.mockResolvedValueOnce(Response.json({ token }));
  await sync.manageClipboard("one", "jwt", "create");
  electron.clipboard.readText.mockReturnValue("");
  electron.clipboard.readImage.mockReturnValueOnce({
    isEmpty: () => false,
    toPNG: () => bytes
  });
  fetch.mockImplementationOnce(async (url, init) => {
    expect(new URL(String(url)).searchParams.get("name")).toBe(
      "剪贴板图片.png"
    );
    const body = init?.body as Blob;
    expect(body.type).toBe("image/png");
    expect(Buffer.from(await body.arrayBuffer())).toEqual(bytes);
    return Response.json({});
  });
  expect(await sync.runClipboardAction("push")).toContain("已上传");
  expect(electron.dialog.showOpenDialog).not.toHaveBeenCalled();
});

test("a binary file is saved intact at the user-selected destination", async () => {
  const bytes = Buffer.from([0, 127, 255]);
  const path = join(profile, "from-phone.bin");
  fetch.mockResolvedValueOnce(Response.json({ token }));
  await sync.manageClipboard("one", "jwt", "create");
  electron.dialog.showSaveDialog.mockResolvedValueOnce({
    canceled: false,
    filePath: path
  });
  fetch.mockResolvedValueOnce(
    Response.json({
      kind: "file",
      revision: 3,
      size: bytes.length,
      name: "附件.bin",
      mimeType: "application/octet-stream",
      deviceName: "手机",
      updatedAt: new Date().toISOString()
    })
  );
  fetch.mockResolvedValueOnce(
    Response.json({ url: "https://file.objchen.cn/files/test" })
  );
  fetch.mockResolvedValueOnce(new Response(bytes));
  expect(await sync.runClipboardAction("pull")).toContain("已保存");
  expect(readFileSync(path)).toEqual(bytes);
});
