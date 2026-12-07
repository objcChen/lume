const mockState = { user: { id: "a" } };
const mockUrls = {
  AUTH_HOST: "https://lume.objchen.cn/_auth",
  API_HOST: "https://lume.objchen.cn/_sync"
};
const mockStorage = {
  getMap: jest.fn(),
  getArray: jest.fn(),
  setArray: jest.fn()
};
const mockFetch = jest.fn();
const mockToken = jest.fn();
jest.mock("react-native", () => ({ Platform: { OS: "android" } }));
jest.mock("react-native-keychain", () => ({}));
jest.mock("react-native-blob-util", () => ({
  config: () => ({ fetch: mockFetch })
}));
jest.mock("react-native-mmkv-storage", () => ({
  MMKVLoader: class {
    withInstanceID() {
      return this;
    }
    setProcessingMode() {
      return this;
    }
    disableIndexing() {
      return this;
    }
    initialize() {
      return mockStorage;
    }
  },
  ProcessingModes: { SINGLE_PROCESS: 0 }
}));
jest.mock("../app/common/database", () => ({
  db: { tokenManager: { getAccessToken: (...args) => mockToken(...args) } }
}));
jest.mock("../app/stores/use-user-store", () => ({
  useUserStore: { getState: () => mockState }
}));
jest.mock("../app/stores/use-setting-store", () => ({
  useSettingStore: { getState: () => ({ settings: { serverUrls: mockUrls } }) }
}));
jest.mock("../app/services/models/protocol", () =>
  require("../../../packages/core/src/assistant/model-protocol")
);
jest.mock("../app/services/models/budget", () => ({
  ...require("../../../packages/core/dist/cjs/assistant/model-budget"),
  ...require("../../../packages/core/dist/cjs/assistant/agent-context")
}));

const { loadModels, testModel } = require("../app/services/models");
beforeEach(() => {
  jest.clearAllMocks();
  mockState.user = { id: "a" };
  mockStorage.getMap.mockReturnValue(undefined);
  mockToken.mockResolvedValue("test-session");
});

test("Android defaults match the three device roles and preserve saved configurations", () => {
  const { roles, providers } = loadModels("a");
  expect(providers).toHaveLength(2);
  expect(roles.main.model).toBe("codex/gpt-6.2-sol");
  expect(roles.vision).toEqual(roles.main);
  expect(roles.light.model).toBe("Workbuddy-deepseek-v4.1-flash");
  const saved = { providers: [], roles };
  mockStorage.getMap.mockReturnValue(saved);
  expect(loadModels("a")).toBe(saved);
});

test("managed model calls send the account token only to the Lume gateway", async () => {
  const { providers, roles } = loadModels("a");
  mockFetch.mockResolvedValue({
    info: () => ({ status: 200 }),
    json: () => ({ choices: [{ message: { content: "OK" } }] })
  });
  await expect(testModel("a", providers[0], roles.main.model)).resolves.toBe(
    "OK"
  );
  const [method, url, headers] = mockFetch.mock.calls[0];
  expect([method, url, headers.Authorization]).toEqual([
    "POST",
    "https://lume.objchen.cn/family-api/v2/models/lume-magpie/chat/completions",
    "Bearer test-session"
  ]);
});

test("account switch while acquiring the token cancels model dispatch", async () => {
  const { providers, roles } = loadModels("a");
  mockToken.mockImplementationOnce(async () => {
    mockState.user = { id: "b" };
    return "new-session";
  });
  await expect(
    testModel("a", providers[0], roles.main.model)
  ).rejects.toThrow();
  expect(mockFetch).not.toHaveBeenCalled();
});
