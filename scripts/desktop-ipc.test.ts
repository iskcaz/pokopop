import { createECDH } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { deriveLanKeys } from "../apps/desktop/src/lan-pairing.js";
import { loadDesktopConfig } from "./desktop-config.mjs";
import { runDesktop } from "./start-desktop.mjs";

// Use current workspace sources even before a desktop build. Only the external
// relay is simulated. HTTP pairing and the trust/session files are real.
const disconnect = vi.hoisted(() => vi.fn());
vi.mock("../apps/desktop/dist/index.js", async () => ({
  ...await import("../apps/desktop/src/index.js"),
  startDesktopDaemon: ({ core }: { core: { isPairingLocked(): boolean } }) => ({
    canEnroll: () => !core.isPairingLocked(),
    ready: Promise.resolve(), isConnected: () => true, disconnectDevice: disconnect, close: async () => {},
  }),
}));
vi.mock("../packages/protocol/dist/index.js", () => import("../packages/protocol/src/index.js"));
vi.mock("node:os", async original => ({
  ...await original<typeof import("node:os")>(),
  // Keep the discovery URI deterministic even on offline builders.
  networkInterfaces: () => ({ test: [{ internal: false, family: "IPv4", address: "192.168.1.20" }] }),
}));

const endpoints = { relayUrl: "wss://relay.example/ws", pageBase: "https://phone.example/pad/" };

function parseFrame(value: string) {
  try { return JSON.parse(value); }
  catch { throw new Error("Invalid desktop response"); } // SyntaxError can include the original payload.
}

function fixture(relay = true) {
  const dir = mkdtempSync(join(tmpdir(), "pokopop-ipc-"));
  const read = (name: string) => parseFrame(readFileSync(join(dir, name), "utf8"));
  const configFile = { advertiseBonjour: false, ...(relay ? endpoints : {}) };
  writeFileSync(join(dir, "config.json"), JSON.stringify(configFile));
  vi.stubEnv("VPAD_HOST_NAME", "Test PC");
  disconnect.mockClear();
  const children: Array<{ input: PassThrough; done: Promise<void> }> = [];
  onTestFinished(async () => {
    try {
      for (const { input, done } of children) { input.end(); await done; }
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function boot() {
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = createInterface({ input: output })[Symbol.asyncIterator]();
    const config = loadDesktopConfig({ env: { VPAD_CONFIG_DIR: dir }, platform: "win32", argv: ["--ipc-stdio"] });
    const done = runDesktop(config, input, output).finally(() => output.end());
    children.push({ input, done });
    const send = (message: object) => input.write(JSON.stringify(message) + "\r\n");
    async function next(type: string) {
      const line = await lines.next();
      if (line.done) { await done; throw new Error("Unexpected IPC EOF"); }
      const frame = parseFrame(line.value);
      expect(frame.type).toBe(type);
      // Never include raw lines or generated secrets in a failed assertion.
      if (type === "state") {
        expect(/secretKey|roomToken|roomId|pairingCode|adminToken|relayUrl|pageBase/.test(line.value)).toBe(false);
        const { roomId, roomToken, secretKey } = read("session.json");
        expect([roomId, roomToken, secretKey].some(value => line.value.includes(value))).toBe(false);
      }
      return frame;
    }
    const state = await next("state");
    expect(state.capabilities.lanDirect).toBe(true);
    const initial = await next("qr_data");
    expect(initial.mode).toBe("lan");
    const uri = `pokopop://lan?ip=192.168.1.20&port=${state.port}&hostId=${state.hostId}&name=Test%20PC`;
    expect(initial.data === uri).toBe(true);
    return { input, done, send, next, state, uri };
  }
  return { dir, read, boot };
}

async function http(port: number, path: string, body?: object): Promise<Record<string, string>> {
  const response = await new Promise<string>((resolve, reject) => {
    const req = request({ hostname: "127.0.0.1", port, path, method: body ? "POST" : "GET", agent: false }, res => {
      let json = "";
      res.setEncoding("utf8").on("data", chunk => { json += chunk; });
      res.on("error", reject).on("end", () => resolve(json));
    });
    req.on("error", reject).end(body && JSON.stringify(body));
  });
  return parseFrame(response);
}

async function androidRequest(port: number) {
  const client = createECDH("prime256v1");
  const publicKey = client.generateKeys();
  const request = () => http(port, "/pair/request", {
    deviceId: "android-test", deviceName: "Test Android", clientType: "android_app",
    clientPublicKey: publicKey.toString("base64"),
  });
  const { requestId, pollToken, serverPublicKey } = await request();
  const serverKey = Buffer.from(serverPublicKey!, "base64");
  const { code } = deriveLanKeys(publicKey, serverKey, client.computeSecret(serverKey));
  const poll = () => http(port, `/pair/status?id=${requestId}&token=${pollToken}`);
  return { request, requestId, code, poll };
}

describe("Windows desktop JSON lines", () => {
  it("matches Android approval to its request, publishes redacted trust and revokes the device", async () => {
    const { boot, read } = fixture();
    const { state, send, next, done } = await boot();
    const { requestId, code, poll } = await androidRequest(state.port);
    const prompt = await next("pairing_prompt");
    expect(prompt.requestId === requestId && !!requestId).toBe(true);
    expect(prompt.code === code && /^\d{6}$/.test(code)).toBe(true);
    expect(prompt.expiresInMs).toBe(60_000);
    send({ type: "pairing_reply", requestId: "stale", allow: true });
    send({ type: "get_qr", mode: "lan" });
    await next("qr_data");
    expect((await poll()).status).toBe("pending");
    send({ type: "pairing_reply", requestId, allow: true });
    const trusted = await next("state");
    expect((await poll()).status).toBe("approved");
    expect(trusted.capabilities.trustedDeviceCount).toBe(1);
    expect(Object.keys(trusted.devices[0]).sort()).toEqual(["clientType", "deviceId", "deviceName", "role"]);
    expect(trusted.devices[0].clientType).toBe("android_app");
    expect(read("trusted-devices.json")[0].adminTokenHash?.length).toBe(64);
    send({ type: "revoke_device", deviceId: "android-test" });
    expect((await next("state")).devices.length).toBe(0);
    expect(disconnect).toHaveBeenCalledWith("android-test");
    expect(read("trusted-devices.json")[0].revokedAt).toBeGreaterThan(0);
    send({ type: "shutdown" });
    await done;
  });

  it("cancels an outstanding prompt on lock, blocks enrollment and persists across EOF", async () => {
    const { boot } = fixture();
    const { state, send, next, input, done } = await boot();
    const { request, requestId, poll } = await androidRequest(state.port);
    await next("pairing_prompt");
    send({ type: "set_pairing_lock", locked: true });
    expect((await next("pairing_cancelled")).requestId === requestId).toBe(true);
    expect((await next("state")).capabilities.pairingLocked).toBe(true);
    send({ type: "pairing_reply", requestId, allow: true });
    send({ type: "get_qr", mode: "relay" });
    expect((await next("qr_data")).data === "").toBe(true);
    expect((await poll()).status).toBe("rejected");
    expect((await request()).error).toBe("PAIRING_LOCKED");
    input.end();
    await done;
    const restarted = await boot();
    expect(restarted.state.capabilities.pairingLocked).toBe(true);
    restarted.send({ type: "set_pairing_lock", locked: false });
    expect((await restarted.next("state")).capabilities.pairingLocked).toBe(false);
  });

  it("rejects invalid endpoints, saves only valid settings and reveals the relay fragment solely on request", async () => {
    const { boot, read } = fixture(false);
    const { state, send, next, done } = await boot();
    expect(state.relayConfigured).toBe(false);
    send({ type: "get_qr", mode: "relay" });
    expect((await next("qr_data")).data === "").toBe(true);
    send({ type: "set_config", ...endpoints, relayUrl: "a".repeat(17 * 1024) });
    expect(Object.keys(await next("command_error"))).toEqual(["type"]);
    send({ type: "set_config", ...endpoints, relayUrl: "wss://relay.example/ws?private=1" });
    expect(Object.keys(await next("config_error"))).toEqual(["type"]);
    expect((await next("state")).relayConfigured).toBe(false);
    expect(read("config.json")).toEqual({ advertiseBonjour: false });
    send({ type: "set_config", ...endpoints, ignored: "drop" });
    await next("config_saved");
    await done;
    expect(read("config.json")).toEqual({ ...endpoints, advertiseBonjour: false });

    const restarted = await boot();
    expect(restarted.state.hostId).toBe(state.hostId);
    expect(restarted.state.relayConfigured).toBe(true);
    restarted.send({ type: "get_qr", mode: "relay" });
    const relay = await restarted.next("qr_data");
    expect(relay.mode).toBe("relay");
    const session = read("session.json");
    const expected = new URLSearchParams({ room: session.roomId, key: session.secretKey, relay: endpoints.relayUrl });
    expect(relay.data === endpoints.pageBase + "#" + expected).toBe(true);
    restarted.send({ type: "get_qr" });
    expect((await restarted.next("qr_data")).data === restarted.uri).toBe(true);
    restarted.send({ type: "set_config", relayUrl: "", pageBase: "" });
    await restarted.next("config_saved");
    await restarted.done;
    expect(read("config.json")).toEqual({ advertiseBonjour: false });
    expect((await boot()).state.relayConfigured).toBe(false);
  });

  it("rotates the private session before exit and reuses the replacement on restart", async () => {
    const { boot, read, dir } = fixture();
    const { state, send, next, done } = await boot();
    const before = read("session.json");
    send({ type: "rotate_session" });
    expect(Object.keys(await next("session_rotated"))).toEqual(["type"]);
    await done;
    const after = read("session.json");
    expect(["roomId", "secretKey", "roomToken"].every(key => after[key] && after[key] !== before[key])).toBe(true);
    expect(readdirSync(dir).sort()).toEqual(["config.json", "session.json"]);
    const restarted = await boot();
    expect(restarted.state.hostId).not.toBe(state.hostId);
    expect(read("session.json").secretKey === after.secretKey).toBe(true);
  });
});
