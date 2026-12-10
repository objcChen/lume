const mockReconcile = jest.fn().mockResolvedValue(undefined);
const mockAccess = jest.fn();
const mockItems = jest.fn();
const mockOwner = jest.fn();
const mockCancel = jest.fn();
const mockPrompted = new Map();
jest.mock("react-native", () => ({
  AppState: { currentState: "active" }, Platform: { OS: "ios" },
  NativeModules: { LumeCalendar: {
    requestAccess: (...args) => mockAccess(...args), reconcile: (...args) => mockReconcile(...args)
  } }
}));
jest.mock("@notifee/react-native", () => ({
  getTriggerNotificationIds: async () => ["a", "a_2", "other"],
  cancelTriggerNotification: (...args) => mockCancel(...args)
}), { virtual: true });
jest.mock("../app/common/database", () => ({ db: {
  isInitialized: true, user: { getUser: () => mockOwner() },
  reminders: { all: { items: () => mockItems() } }
}}));
jest.mock("../app/common/database/mmkv", () => ({ MMKV: {
  getBool: (k) => mockPrompted.get(k), setBool: (k, v) => mockPrompted.set(k, v)
}}));
const { syncSystemCalendar, hasCalendarAlarm } = require("../app/services/system-calendar");
const row = { id: "a", title: "Old", date: 60000, mode: "once" };
beforeEach(() => {
  jest.clearAllMocks(); mockPrompted.clear();
  mockOwner.mockResolvedValue({id: "user"});
  mockAccess.mockResolvedValue(true); mockItems.mockResolvedValue([row]);
});
test("first grant backfills existing rows, sync replaces the snapshot and removes deleted events", async () => {
  await syncSystemCalendar();
  expect(mockAccess).toHaveBeenCalledWith(true);
  expect(mockReconcile.mock.calls[0][1][0]).toMatchObject({ id: "a", start: 60000, alarm: 0 });
  expect(mockCancel.mock.calls).toEqual([["a"], ["a_2"]]);
  mockItems.mockResolvedValue([{ ...row, date: 180000, title: "Moved" }]);
  await syncSystemCalendar();
  expect(mockReconcile.mock.calls[1][1][0]).toMatchObject({ id: "a", start: 180000, title: "Moved" });
  mockItems.mockResolvedValue([]);
  await syncSystemCalendar();
  expect(mockReconcile).toHaveBeenLastCalledWith("user", []);
  expect(hasCalendarAlarm("a")).toBe(false);
});
test("denial leaves app alerts in place and a later grant backfills the same row", async () => {
  mockAccess.mockResolvedValue(false);
  expect(await syncSystemCalendar()).toBe(false);
  expect(mockReconcile).not.toHaveBeenCalled();
  expect(mockCancel).not.toHaveBeenCalled();
  mockAccess.mockResolvedValue(true);
  expect(await syncSystemCalendar()).toBe(true);
  expect(mockAccess).toHaveBeenLastCalledWith(false);
});
test("a changed account during authorization cannot write the previous snapshot", async () => {
  mockOwner.mockResolvedValueOnce({id:"one"}).mockResolvedValueOnce({id:"two"});
  expect(await syncSystemCalendar()).toBe(false);
  expect(mockReconcile).not.toHaveBeenCalled();
});
