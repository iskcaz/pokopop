import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import { loadMacConfig } from "./mac-config.mjs";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "vpad-doctor-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const trust = join(dir, "custom-devices.json");
  const env = { VPAD_CONFIG_DIR: dir, VPAD_TRUST_STORE: trust };
  const run = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "doctor.mjs"), ...args], {
    encoding: "utf8",
    env: { ...env, HOME: dir, VPAD_ASR_PYTHON: join(dir, "python"), VPAD_ASR_MODEL_DIR: join(dir, "models") },
  });
  return { dir, env, trust, run };
}

describe("Mac configuration and doctor", () => {
  it("prefers environment settings per field and never uses a relay in forced LAN mode", () => {
    const { dir, env, trust } = fixture();
    expect(loadMacConfig({ env })).toMatchObject({
      lanOnly: true, relayUrl: "", pageBase: "http://localhost:5173/", trustStorePath: trust,
    });
    const config = { relayUrl: "wss://relay.example/ws", pageBase: "https://page.example/app/" };
    writeFileSync(join(dir, "config.json"), JSON.stringify(config));
    expect(loadMacConfig({ env })).toMatchObject({ ...config, lanOnly: false });
    const overrides = { ...env, VPAD_RELAY_URL: "wss://other.example/ws" };
    expect(loadMacConfig({ env: overrides })).toMatchObject({ ...config, relayUrl: overrides.VPAD_RELAY_URL });
    expect(loadMacConfig({ env: { ...overrides, VPAD_PAGE_BASE: "https://other.example/" }, argv: ["--lan-only"] }))
      .toMatchObject({ lanOnly: true, relayUrl: "", pageBase: "https://other.example/" });
  });

  it("rejects credentials in URLs and hides malformed config contents", () => {
    const { dir, env, run } = fixture();
    for (const url of ["wss://user:private@example.org/", "wss://example.org/?key=private", "wss://example.org/#private"]) {
      expect(() => loadMacConfig({ env: { ...env, VPAD_RELAY_URL: url } })).toThrow(/relayUrl/);
    }
    writeFileSync(join(dir, "config.json"), "invalid-private-config");
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("config.json");
    expect(result.stderr).not.toContain("private");
  });

  it("keeps the default diagnostic read-only even on first use", () => {
    const { dir, run } = fixture();
    const result = run();
    expect(result.status, result.stderr).toBe(0);
    for (const section of ["Mac 辅助程序", "辅助功能权限", "本地离线语音", "仅局域网", "已配对设备"]) {
      expect(result.stdout).toContain(section);
    }
    expect(readdirSync(dir)).toEqual([]);
  });

  it("lists legacy devices, promotes only trusted IDs and preserves revocations", () => {
    const { trust, run } = fixture();
    writeFileSync(trust, JSON.stringify([
      { deviceId: "phone", deviceName: "Phone\n1", trustedAt: 123 },
      { deviceId: "old", clientType: "web", trustedAt: 456, revokedAt: 789 },
    ]));
    const list = run("--devices");
    expect(list.status, list.stderr).toBe(0);
    expect(list.stdout).toContain("phone\tPhone 1\tmember\tunknown\t已信任");
    expect(list.stdout).toContain("old\t—\tmember\tweb\t已撤销");
    expect(run("--promote", "phone").status).toBe(0);
    expect(JSON.parse(readFileSync(trust, "utf8"))[0].role).toBe("admin");
    expect(run("--revoke", "phone").status).toBe(0);
    const revoked = readFileSync(trust, "utf8");
    expect(JSON.parse(revoked)[0].revokedAt).toBeTypeOf("number");
    expect(run("--promote", "phone").status).toBe(1);
    expect(run("--promote", "unknown").status).toBe(1);
    expect(readFileSync(trust, "utf8")).toBe(revoked);
  });
});
