import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadDesktopConfig, sanitizeIpcState } from "./desktop-config.mjs";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

describe("desktop config", () => {
  it("uses PokoPop under APPDATA on Windows and accepts an explicit override", () => {
    const appData = mkdtempSync(join(tmpdir(), "pokopop-appdata-"));
    dirs.push(appData);
    const windows = loadDesktopConfig({ platform: "win32", env: { APPDATA: appData }, argv: [] });
    expect(windows.configDir).toBe(join(appData, "PokoPop"));
    expect(windows.helperBin).toMatch(/vpad-win-helper\.exe$/);
    const profile = loadDesktopConfig({ platform: "win32", env: { USERPROFILE: appData, VPAD_HELPER_BIN: "helper.exe" }, argv: [] });
    expect(profile.configDir).toBe(join(appData, "AppData", "Roaming", "PokoPop"));
    expect(profile.helperBin).toBe("helper.exe");
    const dir = mkdtempSync(join(tmpdir(), "pokopop-config-"));
    dirs.push(dir);
    writeFileSync(join(dir, "config.json"), JSON.stringify({ relayUrl: "wss://relay.example/", pageBase: "https://phone.example/" }));
    const loaded = loadDesktopConfig({ platform: "win32", env: { VPAD_CONFIG_DIR: dir }, argv: ["--lan-only", "--lock", "--ipc-stdio"] });
    expect(loaded).toMatchObject({ configDir: dir, lanOnly: true, lock: true, ipcStdio: true });
    expect(loaded.relayUrl).toBe("");
  });

  it("uses the macOS XDG-style config path and keeps helper paths platform-specific", () => {
    const home = mkdtempSync(join(tmpdir(), "pokopop-home-"));
    dirs.push(home);
    const mac = loadDesktopConfig({ platform: "darwin", env: { HOME: home }, argv: [] });
    expect(mac.configDir).toBe(join(home, ".config", "vpad"));
    expect(mac.helperBin).toMatch(/apps[\\/]desktop[\\/]mac-helper[\\/]vpad-mac-helper/);
    expect(mac.trustStorePath).toBe(join(home, ".config", "vpad", "trusted-devices.json"));
  });

  it("allows only endpoint origins without credentials, query, or fragment", () => {
    expect(() => loadDesktopConfig({ env: { VPAD_RELAY_URL: "wss://relay.example/x?secret=1" }, argv: [] })).toThrow();
    expect(() => loadDesktopConfig({ env: { VPAD_PAGE_BASE: "https://user:pass@example/" }, argv: [] })).toThrow();
  });

  it("keeps credentials and prompt text out of IPC state", () => {
    const line = JSON.stringify(sanitizeIpcState({ hostName: "PokoPop Windows", hostId: "abc", roomId: "r", secretKey: "s", roomToken: "t", prompt: "用户提示词", capabilities: { lanDirect: true }, devices: [{ deviceId: "d", adminTokenHash: "hash", deviceName: "手机" }] }));
    expect(line).not.toMatch(/secretKey|roomToken|adminToken|提示词|adminTokenHash/);
    expect(JSON.parse(line)).toMatchObject({ type: "state", hostName: "PokoPop Windows", capabilities: { lanDirect: true } });
  });

  it("does not copy arbitrary IPC fields or nested secrets", () => {
    const state = sanitizeIpcState({
      hostName: "host", relayConfigured: true, pid: 42, session: { secretKey: "hidden" },
      capabilities: { relayConnected: true, secretKey: "hidden" },
      devices: [null, { deviceId: "old", revokedAt: 0 }, { deviceId: "d", clientType: "android_app", adminTokenHash: "hidden", extra: "drop" }],
    });
    expect(state).toEqual({
      type: "state", hostName: "host", relayConfigured: true,
      capabilities: { relayConnected: true },
      devices: [{ deviceId: "d", clientType: "android_app" }],
    });
  });
});

