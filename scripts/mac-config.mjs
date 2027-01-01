import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

function readConfig(path) {
  try {
    const config = JSON.parse(readFileSync(path, "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
    return config;
  } catch (error) {
    if (error.code === "ENOENT") return {};
    // JSON parse errors can contain a fragment of the input.
    throw new Error("无法读取 config.json，请检查文件权限与 JSON 对象格式。");
  }
}

function endpoint(name, value, protocols) {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null;
  if (!url || !protocols.includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} 需要有效的 ${protocols.join(" / ")} 地址，不能包含登录信息、查询参数或片段。`);
  }
  return url.href;
}

export function loadMacConfig({ env = process.env, argv = process.argv.slice(2) } = {}) {
  const configDir = env.VPAD_CONFIG_DIR || join(homedir(), ".config/vpad");
  const config = readConfig(join(configDir, "config.json"));
  const relay = argv.includes("--lan-only") ? "" : env.VPAD_RELAY_URL ?? config.relayUrl ?? "";
  return {
    configDir,
    trustStorePath: env.VPAD_TRUST_STORE || join(configDir, "trusted-devices.json"),
    relayUrl: relay === "" ? "" : endpoint("relayUrl", relay, ["ws:", "wss:"]),
    pageBase: endpoint("pageBase", env.VPAD_PAGE_BASE || config.pageBase || "http://localhost:5173/", ["http:", "https:"]),
    lanOnly: relay === "",
    helperBin: resolve(import.meta.dirname, "../apps/desktop/mac-helper/vpad-mac-helper"),
  };
}

export function printHelperGuidance(health) {
  if (!health.helperReady) {
    console.warn("⚠ Mac 辅助程序不可用。请在 Mac 安装 Xcode 命令行工具，运行 pnpm build 后重试。");
  } else if (health.accessibilityGranted !== true) {
    console.warn("⚠ 请在「系统设置 → 隐私与安全性 → 辅助功能」中添加并允许 apps/desktop/mac-helper/vpad-mac-helper，然后运行 pnpm run doctor 复查。");
  }
}
