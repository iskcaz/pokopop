import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

function readConfig(path) {
  try {
    const value = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch (error) {
    if (error?.code === "ENOENT") return {};
    // Never echo malformed config content. It may contain credentials.
    throw new Error("无法读取 config.json，请检查文件权限与 JSON 对象格式。");
  }
}

function endpoint(name, value, protocols) {
  const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null;
  if (!url || !protocols.includes(url.protocol) || !/^[a-z]+:\/\/[^/]/i.test(value) ||
      url.username || url.password || /[?#@\\\s\x00-\x1f]/.test(value)) {
    throw new Error(`${name} 需要有效的 ${protocols.join(" / ")} 地址，不能包含登录信息、查询参数或片段。`);
  }
  return url.href;
}

// No JSON payloads or OS errors are echoed by the stdio protocol.
export function writePrivateJson(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function savePairingLock(configDir, locked) {
  const path = join(configDir, "config.json");
  writePrivateJson(path, { ...readConfig(path), pairingLocked: locked });
}

export function saveRelayConfig(configDir, { relayUrl, pageBase }) {
  const path = join(configDir, "config.json");
  const current = readConfig(path);
  // The Windows settings panel submits both fields. Empty fields disable relay.
  if (relayUrl === "" && pageBase === "") {
    delete current.relayUrl;
    delete current.pageBase;
  } else {
    current.relayUrl = endpoint("relayUrl", relayUrl, ["wss:"]);
    current.pageBase = endpoint("pageBase", pageBase, ["https:"]);
    // Reject overlong links here instead of saving an unscannable Version > 15.
    const preview = new URL(current.pageBase);
    preview.hash = new URLSearchParams({ room: randomUUID(), key: "+".repeat(43) + "=", relay: current.relayUrl }).toString();
    if (Buffer.byteLength(preview.href) > 412) throw new Error("地址过长");
  }
  writePrivateJson(path, current);
}

function hasArg(argv, name) {
  return argv.includes(name);
}

/** Load shared desktop settings without ever returning session secrets. */
export function loadDesktopConfig({ env = process.env, argv = process.argv.slice(2), platform = process.platform } = {}) {
  // Resolve the home directory from the supplied environment first so callers
  // and tests can model another user without mutating process.env.
  const home = env.HOME || env.USERPROFILE || homedir();
  const appData = env.APPDATA || join(home, "AppData", "Roaming");
  const defaultDir = platform === "win32" ? join(appData, "PokoPop") : join(home, ".config", "vpad");
  const configDir = env.VPAD_CONFIG_DIR || defaultDir;
  const config = readConfig(join(configDir, "config.json"));
  const relay = hasArg(argv, "--lan-only") ? "" : env.VPAD_RELAY_URL ?? config.relayUrl ?? "";
  const helperBin = platform === "win32"
    ? (env.VPAD_HELPER_BIN || resolve(import.meta.dirname, "../apps/desktop/win-helper/vpad-win-helper.exe"))
    : resolve(import.meta.dirname, "../apps/desktop/mac-helper/vpad-mac-helper");
  return {
    platform,
    configDir,
    trustStorePath: env.VPAD_TRUST_STORE || join(configDir, "trusted-devices.json"),
    relayUrl: relay === "" ? "" : endpoint("relayUrl", relay, ["ws:", "wss:"]),
    pageBase: endpoint("pageBase", env.VPAD_PAGE_BASE || config.pageBase || "http://localhost:5173/", ["http:", "https:"]),
    lanOnly: relay === "",
    lock: hasArg(argv, "--lock") || config.pairingLocked === true,
    rotate: hasArg(argv, "--rotate"),
    ipcStdio: hasArg(argv, "--ipc-stdio"),
    advertiseBonjour: config.advertiseBonjour !== false,
    helperBin,
  };
}

export function sanitizeIpcState(state) {
  if (!state || typeof state !== "object") return {};
  const source = state;
  // Keep this allow-list deliberately small. In particular, never spread a
  // credentials/session/config object into a JSON line sent to the tray app.
  return {
    type: "state",
    ...(typeof source.hostName === "string" ? { hostName: source.hostName.slice(0, 128) } : {}),
    ...(typeof source.hostId === "string" ? { hostId: source.hostId.slice(0, 64) } : {}),
    ...(typeof source.port === "number" ? { port: source.port } : {}),
    ...(typeof source.relayConfigured === "boolean" ? { relayConfigured: source.relayConfigured } : {}),
    ...(Array.isArray(source.lanIps) ? { lanIps: source.lanIps.filter((ip) => typeof ip === "string").slice(0, 16) } : {}),
    ...(source.capabilities && typeof source.capabilities === "object" ? {
      capabilities: {
        ...(typeof source.capabilities.lanDirect === "boolean" ? { lanDirect: source.capabilities.lanDirect } : {}),
        ...(typeof source.capabilities.relayConnected === "boolean" ? { relayConnected: source.capabilities.relayConnected } : {}),
        ...(typeof source.capabilities.relayPairingAvailable === "boolean" ? { relayPairingAvailable: source.capabilities.relayPairingAvailable } : {}),
        ...(typeof source.capabilities.pairingLocked === "boolean" ? { pairingLocked: source.capabilities.pairingLocked } : {}),
        ...(typeof source.capabilities.onlineMobileCount === "number" ? { onlineMobileCount: source.capabilities.onlineMobileCount } : {}),
        ...(typeof source.capabilities.trustedDeviceCount === "number" ? { trustedDeviceCount: source.capabilities.trustedDeviceCount } : {}),
      },
    } : {}),
    ...(Array.isArray(source.devices) ? {
      devices: source.devices.filter(device => device && device.revokedAt === undefined && typeof device.deviceId === "string").map((device) => ({
        deviceId: device.deviceId.slice(0, 128),
        ...(typeof device.deviceName === "string" ? { deviceName: device.deviceName.slice(0, 64) } : {}),
        ...(typeof device.role === "string" ? { role: device.role } : {}),
        ...(typeof device.clientType === "string" ? { clientType: device.clientType } : {}),
      })),
    } : {}),
  };
}

export function ipcLine(value) {
  return JSON.stringify(sanitizeIpcState(value));
}

