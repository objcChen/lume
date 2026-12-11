const path = require("node:path");
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");

module.exports = function buildCalendar(output) {
  const root = path.resolve(__dirname, "..");
  const nodeHeaders = process.env.NODE_INCLUDE_DIR ||
    path.resolve(path.dirname(fs.realpathSync(process.execPath)), "../include/node");
  const common = ["-fobjc-arc", "-mmacosx-version-min=12.0", "-arch", "arm64", "-arch", "x86_64"];
  execFileSync("xcrun", ["clang++", ...common, "-std=c++17", "-DNAPI_VERSION=8",
    "-I" + nodeHeaders, "-I" + path.dirname(require.resolve("node-addon-api/package.json")),
    "-x", "objective-c++", path.join(root, "native/calendar/addon.mm"),
    path.resolve(root, "../../packages/apple-calendar/LumeEventCalendar.m"),
    "-bundle", "-undefined", "dynamic_lookup", "-framework", "EventKit", "-framework", "Foundation",
    "-o", output], { stdio: "inherit" });
};
