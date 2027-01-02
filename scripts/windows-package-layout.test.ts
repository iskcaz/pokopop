import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeIco, verifyNodeRuntime } from "./build-windows.mjs";
import { stageWindowsApp } from "./windows-package-layout.mjs";

const root = join(import.meta.dirname, "..");

describe("Windows portable runtime layout", () => {
  it("loads the staged ESM modules outside the workspace with only production files", () => {
    const appDir = mkdtempSync(join(tmpdir(), "pokopop win layout-"));
    try {
      stageWindowsApp(root, appDir);
      const files = readdirSync(appDir, { recursive: true, encoding: "utf8" }).map(file => file.replaceAll("\\", "/"));
      expect(files).toEqual(expect.arrayContaining([
        "scripts/start-desktop.mjs", "scripts/desktop-config.mjs", "apps/desktop/dist/index.js",
        "packages/protocol/dist/index.js", "node_modules/@vpad/protocol/dist/index.js",
        ...["ws", "qrcode", "zod", "dijkstrajs", "pngjs"].map(pkg => `node_modules/${pkg}/package.json`),
      ]));
      expect(JSON.parse(readFileSync(join(appDir, "package.json"), "utf8")).type).toBe("module");
      for (const file of files) {
        expect(lstatSync(join(appDir, file)).isSymbolicLink(), file).toBe(false);
        expect(file).not.toMatch(/(?:^|\/)(?:src|tests?|coverage|bin|\.pnpm)(\/|$)|\/node_modules|\.(?:ts|map|test\.js)$/);
      }
      // An external Node process avoids Vite's workspace resolver and module cache.
      execFileSync(process.execPath, ["--check", "scripts/start-desktop.mjs"], { cwd: appDir });
      execFileSync(process.execPath, ["--input-type=module", "-e", `
        import assert from "node:assert/strict";
        import { DesktopCore, renderPairingQr } from "./apps/desktop/dist/index.js";
        import { deriveRoomToken } from "./packages/protocol/dist/index.js";
        import * as protocol from "@vpad/protocol";
        import { runDesktop } from "./scripts/start-desktop.mjs";
        assert.equal(typeof runDesktop, "function");
        assert.equal(deriveRoomToken, protocol.deriveRoomToken);
        assert.equal(typeof DesktopCore, "function");
        assert.ok(await renderPairingQr("test"));
      `], { cwd: appDir, env: { ...process.env, NODE_PATH: "" } });
    } finally {
      rmSync(appDir, { recursive: true, force: true });
    }
  });

  it("uses the real dimensions and offsets for every icon in the ICO directory", () => {
    const ico = makeIco(readFileSync(join(root, "apps/mobile-web/public/icon-192.png")));
    expect(ico.readUInt16LE(2)).toBe(1);
    const count = ico.readUInt16LE(4);
    expect(count).toBeGreaterThan(0);
    let offset = 6 + count * 16;
    for (let i = 0; i < count; ++i) {
      const start = 6 + 16 * i;
      expect(ico.readUInt32LE(start + 12)).toBe(offset);
      expect(ico.readUInt32BE(offset + 16)).toBe(ico[start]);
      expect(ico.readUInt32BE(offset + 20)).toBe(ico[start + 1]);
      offset += ico.readUInt32LE(start + 8);
    }
    expect(offset).toBe(ico.length);
  });
});

describe("Windows Node runtime verification", () => {
  function fixture(machine = 0x8664, major = 24) {
    const bytes = Buffer.alloc(320);
    bytes.write("MZ");
    bytes.writeUInt32LE(64, 60);
    bytes.write("PE", 64);
    bytes.writeUInt16LE(machine, 68);
    bytes.writeUInt16LE(0x20b, 88);
    bytes.write("VS_VERSION_INFO\0", 128, "utf16le");
    bytes.writeUInt32LE(0xfeef04bd, 160);
    bytes.writeUInt16LE(major, 170);
    const sums = createHash("sha256").update(bytes).digest("hex") + "  win-x64/node.exe\r\n";
    return { bytes, sums };
  }

  it("requires a unique exact win-x64/node.exe checksum", () => {
    const { bytes, sums } = fixture();
    expect(verifyNodeRuntime(bytes, sums)).toBe("24.0.0");
    for (const invalid of ["", sums + sums, sums.replace("x64", "arm64"), sums.replace("node.exe", "node.exe.zip")]) {
      expect(() => verifyNodeRuntime(bytes, invalid)).toThrow(/SHASUMS/);
    }
    bytes[31] = 1;
    expect(() => verifyNodeRuntime(bytes, sums)).toThrow(/SHASUMS/);
  });

  it("rejects another architecture or Node major even with its matching checksum", () => {
    for (const { bytes, sums } of [fixture(0xaa64), fixture(0x8664, 22)]) {
      expect(() => verifyNodeRuntime(bytes, sums)).toThrow(/Windows x64|Node 24/);
    }
  });

  it("fails early if the release inputs are missing", () => {
    const result = spawnSync(process.execPath, ["scripts/build-windows.mjs"], {
      cwd: root, encoding: "utf8", env: { ...process.env, VPAD_NODE_EXE: "", VPAD_NODE_SHASUMS: "" },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("--shasums");
  });
});

describe("Windows tray and installer contracts", () => {
  const read = (name: string) => readFileSync(join(root, "apps/desktop", name), "utf8");
  it("uses the same IPC command names and payload fields as the desktop integration tests", () => {
    const bridge = read("win-app/DaemonBridge.cs");
    const commands = [...bridge.matchAll(/new \{ type = "([a-z_]+)"([^}]*)\}/g)]
      .map(([, type, rest]) => [type, rest!.split(",").map(key => key.trim()).filter(Boolean)]);
    expect(Object.fromEntries(commands)).toEqual({
      pairing_reply: ["requestId", "allow"], revoke_device: ["deviceId"], set_pairing_lock: ["locked"],
      set_config: ["relayUrl", "pageBase"], rotate_session: [], get_qr: ["mode"], shutdown: [],
    });
    const events = [...bridge.matchAll(/case "([a-z_]+)":/g)].map(([, type]) => type);
    expect(events).toEqual(expect.arrayContaining(["state", "pairing_prompt", "qr_data", "pairing_cancelled",
      "session_rotated", "config_saved", "command_error", "config_error"]));
    expect(bridge).toContain('Path.Combine(root, "app", "scripts", "start-desktop.mjs")');
    expect(bridge).toContain('info.EnvironmentVariables["VPAD_HELPER_BIN"] = Path.Combine(root, "vpad-win-helper.exe")');
    expect(bridge).toContain("--ipc-stdio");
    expect(bridge).toContain("CreateNoWindow = true");
  });

  it("keeps a common helper allow-list, single-instance exit signal and startup value", async () => {
    const { DEFAULT_ALLOWED_BUNDLE_IDS } = await import("../apps/desktop/src/pairing.js");
    const helper = read("win-helper/WindowAutomation.cs");
    const matches = helper.match(/Allowed = new HashSet<string>[^;]+;/)?.[0] ?? "";
    const actual = [...matches.matchAll(/"([a-z0-9_-]+\.exe)"/g)].map(([, image]) => "win:" + image);
    expect(actual.sort()).toEqual(DEFAULT_ALLOWED_BUNDLE_IDS.filter(id => id.startsWith("win:")).sort());
    const installer = read("win-installer/PokoPop.iss");
    const program = read("win-app/Program.cs");
    const mutex = program.match(/MutexName = @"([^"]+)"/)?.[1];
    expect(mutex).toBe("Local\\PokoPopWindowsApp");
    expect(program).toContain('MutexName + "_Exit"');
    expect(installer).toContain("'" + mutex + "_Exit'");
    expect(installer).toContain('ValueName: "PokoPop"');
    expect(read("win-app/MainForm.cs")).toContain('key.SetValue("PokoPop", StartupCommand');
    expect(read("win-app/JobObject.cs")).toContain("JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000");
    expect(read("win-app/PairingPromptForm.cs")).toContain("ActiveControl = reject;");
  });
});
