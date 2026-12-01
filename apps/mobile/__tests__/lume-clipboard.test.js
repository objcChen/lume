const mockClipboard = { getString: jest.fn(), setString: jest.fn() };
const mockNative = {
  getClipboardCredentials: jest.fn(),
  setClipboardCredentials: jest.fn(),
  clearClipboardCredentials: jest.fn()
};
let mockOwner = "account-a";
const mockAccountListeners = new Set();
const mockBase = "https://lume.objchen.cn/family-api";
const mockToken = "lcb_" + "t".repeat(43);

jest.mock(
  "react-native",
  () => ({
    Platform: { OS: "ios" },
    NativeModules: { LumeClipboard: mockNative }
  }),
  { virtual: true }
);
jest.mock("@react-native-clipboard/clipboard", () => mockClipboard);
jest.mock("react-native-device-info", () => ({ getModel: () => "Phone" }));
jest.mock("../app/common/database", () => ({
  db: {
    user: { getUser: async () => ({ id: mockOwner }) },
    tokenManager: { getAccessToken: async () => "test-account-token" }
  }
}));
jest.mock("../app/stores/use-user-store", () => ({
  useUserStore: {
    getState: () => ({ user: { id: mockOwner } }),
    subscribe: (listener) => {
      mockAccountListeners.add(listener);
      return () => mockAccountListeners.delete(listener);
    }
  }
}));
jest.mock("../app/stores/use-setting-store", () => ({
  useSettingStore: {
    getState: () => ({
      setAppDidEnterBackgroundForAction: jest.fn(),
      settings: {
        serverUrls: {
          AUTH_HOST: "https://lume.objchen.cn/_auth",
          API_HOST: "https://lume.objchen.cn/_sync"
        }
      }
    })
  }
}));

const {
  configureClipboard,
  transferClipboard
} = require("../app/services/lume-clipboard");
const originalFetch = global.fetch;

beforeEach(() => {
  jest.clearAllMocks();
  mockOwner = "account-a";
  mockNative.getClipboardCredentials.mockResolvedValue({
    token: mockToken,
    owner: mockOwner,
    baseUrl: mockBase
  });
  global.fetch = jest.fn();
});
afterEach(() => {
  global.fetch = originalFetch;
});

test("adding a second device preserves the original account credential", async () => {
  global.fetch.mockResolvedValue({ status: 412, ok: false });
  await expect(configureClipboard("create")).rejects.toThrow("已有凭据");
  expect(global.fetch.mock.calls[0][1].headers["If-None-Match"]).toBe("*");
  expect(mockNative.setClipboardCredentials).not.toHaveBeenCalled();
});

test("import verifies ownership before saving to native storage", async () => {
  mockClipboard.getString.mockResolvedValue(mockToken);
  global.fetch.mockResolvedValue({ status: 403, ok: false });
  await expect(configureClipboard("import")).rejects.toThrow("不属于当前账号");
  expect(global.fetch.mock.calls[0][1].method).toBe("HEAD");
  expect(mockNative.setClipboardCredentials).not.toHaveBeenCalled();
});

test("an empty or expired cloud slot leaves the system clipboard intact", async () => {
  global.fetch.mockResolvedValue({ status: 204, ok: true });
  await expect(transferClipboard("pull")).rejects.toThrow("为空或已过期");
  expect(mockClipboard.setString).not.toHaveBeenCalled();
});

test("account changes during a pull discard the response", async () => {
  global.fetch.mockImplementation(async () => {
    mockOwner = "account-b";
    return {
      status: 200,
      ok: true,
      json: async () => ({ content: "old account" })
    };
  });
  await expect(transferClipboard("pull")).rejects.toThrow("账号已切换");
  expect(mockClipboard.setString).not.toHaveBeenCalled();
});

test("empty and excessive UTF-8 text never reach the server", async () => {
  for (const text of ["", "a\0b", "😀".repeat(16385)]) {
    mockClipboard.getString.mockResolvedValue(text);
    await expect(transferClipboard("push")).rejects.toThrow();
  }
  expect(global.fetch).not.toHaveBeenCalled();
});

const mockBlobFetch = jest.fn();
const mockFs = {
  dirs: { CacheDir: "/private/cache" },
  stat: jest.fn(),
  mkdir: jest.fn(),
  unlink: jest.fn(async () => {})
};
const mockSave = jest.fn();
jest.mock("react-native-blob-util", () => ({
  fs: mockFs,
  config: () => ({ fetch: mockBlobFetch }),
  wrap: (path) => "file-body:" + path
}));
jest.mock("@react-native-documents/picker", () => ({
  saveDocuments: (...args) => mockSave(...args)
}));

const session = { owner: "account-a", token: mockToken, baseUrl: mockBase };
const image = {
  kind: "file",
  name: "日 记.png",
  mimeType: "image/png",
  size: 12,
  revision: 7,
  deviceName: "desktop",
  updatedAt: "2026-12-01T00:00:00Z",
  expiresAt: null
};
function blobResponse(status, onComplete) {
  const task = Promise.resolve().then(() => {
    if (onComplete) onComplete();
    return { info: () => ({ status }) };
  });
  task.progress = task.uploadProgress = () => task;
  task.cancel = jest.fn();
  return task;
}
const transfers = () => ({
  signal: new AbortController().signal,
  progress: jest.fn()
});
const fileService = () => require("../app/services/lume-clipboard-files");

test("file uploads use a native file body and authenticated family endpoint", async () => {
  mockFs.stat.mockResolvedValue({ size: 12 });
  mockBlobFetch.mockReturnValue(blobResponse(200));
  await fileService().uploadClipboardFile(
    session,
    { ...image, path: "/tmp/photo" },
    transfers()
  );
  const [method, url, headers, body] = mockBlobFetch.mock.calls[0];
  expect(method).toBe("PUT");
  expect(decodeURIComponent(url)).toBe(
    mockBase + "/v2/clipboard/file?name=日 记.png&deviceName=Phone"
  );
  expect(headers.Authorization).toBe("Bearer " + mockToken);
  expect(headers["Content-Type"]).toBe("image/png");
  expect(body).toBe("file-body:/tmp/photo");
});

test("file uploads reject oversized files and an account change during selection", async () => {
  const source = { ...image, path: "/tmp/photo" };
  mockFs.stat.mockResolvedValue({ size: 100 * 1024 * 1024 + 1 });
  await expect(
    fileService().uploadClipboardFile(session, source, transfers())
  ).rejects.toThrow("100 MiB");
  mockFs.stat.mockResolvedValue({ size: 12 });
  mockOwner = "account-b";
  await expect(
    fileService().uploadClipboardFile(session, source, transfers())
  ).rejects.toThrow();
  expect(mockBlobFetch).not.toHaveBeenCalled();
});

test("revision-bound downloads never forward account credentials and discard stale files", async () => {
  const url = "https://file.objchen.cn/files/check?signature=test";
  global.fetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ url })
  });
  mockFs.stat.mockResolvedValue({ size: 12 });
  mockBlobFetch.mockImplementation(() =>
    blobResponse(200, () => {
      mockOwner = "account-b";
    })
  );
  await expect(
    fileService().saveClipboardFile(session, image, transfers())
  ).rejects.toThrow();
  expect(global.fetch.mock.calls[0][0]).toBe(
    mockBase + "/v2/clipboard/file?revision=7"
  );
  expect(mockBlobFetch.mock.calls[0][1]).toBe(url);
  expect(mockBlobFetch.mock.calls[0][2]?.Authorization).toBeUndefined();
  expect(mockSave).not.toHaveBeenCalled();
  expect(mockFs.unlink).toHaveBeenCalled();
});

test("logging out aborts a native upload in flight", async () => {
  mockFs.stat.mockResolvedValue({ size: 12 });
  let task;
  mockBlobFetch.mockImplementation(() => {
    task = blobResponse(200, () => {
      for (const listener of mockAccountListeners) listener({ isLoggingOut: true });
    });
    return task;
  });
  await expect(
    fileService().uploadClipboardFile(
      session,
      { ...image, path: "/tmp/photo" },
      transfers()
    )
  ).rejects.toThrow();
  expect(task.cancel).toHaveBeenCalledTimes(1);
});

test("successful downloads preserve the displayed file name in the system save dialog", async () => {
  const url = "https://file.objchen.cn/files/check?signature=test";
  global.fetch.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => ({ url })
  });
  mockFs.stat.mockResolvedValue({ size: 12 });
  mockBlobFetch.mockReturnValue(blobResponse(200));
  mockSave.mockResolvedValue([{ uri: "file:///user/export.png", error: null }]);
  await fileService().saveClipboardFile(session, image, transfers());
  const options = mockSave.mock.calls[0][0];
  expect(options.sourceUris[0]).toContain(encodeURIComponent(image.name));
  expect(options.fileName).toBe(image.name);
  expect(mockFs.unlink).toHaveBeenCalled();
});
