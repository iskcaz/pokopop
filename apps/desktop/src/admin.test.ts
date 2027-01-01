import { execFileSync } from "node:child_process";
import { on, once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { WebSocket } from "ws";
import {
  decryptEnvelope, deriveDirectionKeys, encryptEnvelope, randomSessionNonce, SessionReplayRegistry,
  type AdminRequest,
} from "@vpad/protocol";
import { createRelayServer } from "@vpad/relay";
import { createPairing, DesktopCore, DeviceTrustStore, generateAdminToken, hashAdminToken, MockDesktopInjector, startDesktopDaemon } from "./index.js";

const list = { type: "admin.request", requestId: "list", action: "list_devices" } as const;
const lock = { ...list, requestId: "lock", action: "set_pairing_lock", locked: true } as const;
const revoke = (targetDeviceId: string): AdminRequest => ({
  ...list, requestId: "revoke", action: "revoke_device", targetDeviceId,
});

describe("desktop device administration", () => {
  it("loads legacy members, persists activity and observes CLI edits before the next authorization", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vpad-admin-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const trustStorePath = join(dir, "trusted-devices.json");
    writeFileSync(trustStorePath, JSON.stringify([{ deviceId: "phone", trustedAt: 1 }]));
    const core = new DesktopCore({ trustStorePath });
    const doctor = (action: string) => execFileSync(process.execPath, [
      join(import.meta.dirname, "../../../scripts/doctor.mjs"), action, "phone",
    ], { env: { HOME: dir, VPAD_CONFIG_DIR: dir, VPAD_TRUST_STORE: trustStorePath } });

    expect(core.trust.getRole("phone")).toBe("member");
    expect(await core.handle(lock, "phone")).toMatchObject({ ok: false, reasonCode: "FORBIDDEN" });
    expect(new DeviceTrustStore(trustStorePath).list()).toEqual([
      { deviceId: "phone", trustedAt: 1, role: "member", clientType: "unknown", lastSeenAt: expect.any(Number) },
    ]);
    doctor("--promote");
    expect(await core.handle(lock, "phone")).toMatchObject({ ok: true, pairingLocked: true });
    doctor("--revoke");
    expect(await core.handle(list, "phone")).toMatchObject({ ok: false, reasonCode: "UNPAIRED" });
    expect(core.trust.isAdmin("phone")).toBe(false);
    expect(core.trust.setRole("phone", "admin")).toBe(false);
    expect(core.trust.trustIfNotRevoked("phone")).toBe(false);
    const meta = { role: "admin", clientType: "ios_app", deviceName: "New Phone" } as const;
    core.trust.trust("phone", meta);
    const reloaded = new DeviceTrustStore(trustStorePath);
    expect(reloaded.list()).toEqual([{ ...meta, deviceId: "phone", trustedAt: expect.any(Number) }]);
    expect(reloaded.isAdmin("phone")).toBe(true);
  });

  it("retains explicit lock changes when runtime callbacks are omitted", async () => {
    const core = new DesktopCore({ getRuntimeState: () => ({
      onlineMobileCount: 0, relayConnected: false, lanDirectReady: false, pairingLocked: false,
    }) });
    core.trust.trust("app", { role: "admin" });
    await core.handle(lock, "app");
    expect(core.isPairingLocked()).toBe(true);
    expect((await core.snapshot()).capabilities?.pairingLocked).toBe(true);
    await core.handle({ ...lock, locked: false }, "app");
    expect(core.isPairingLocked()).toBe(false);
  });

  it("reports live health and caller-specific capabilities, orders devices and guards mutations", async () => {
    const injector = new MockDesktopInjector();
    injector.healthState = { helperReady: false, accessibilityGranted: null, error: "private" };
    const runtime = {
      lanDirectReady: true, relayConnected: false, onlineMobileCount: 1, pairingLocked: false,
      onDeviceRevoked: vi.fn(),
      onPairingLockChange: vi.fn((value: boolean) => { runtime.pairingLocked = value; }),
    };
    const core = new DesktopCore({ injector, getRuntimeState: () => runtime });
    const now = vi.spyOn(Date, "now").mockReturnValue(100);
    onTestFinished(() => { now.mockRestore(); });
    core.trust.trust("web", { clientType: "web" });
    now.mockReturnValue(200);
    core.trust.trust("app", { role: "admin", clientType: "ios_app" });
    now.mockReturnValue(300);
    expect(await core.handle(list, "web")).toMatchObject({
      type: "admin.response", requestId: "list", ok: true,
      devices: [
        { deviceId: "web", role: "member", isCurrent: true, lastSeenAt: 300 },
        { deviceId: "app", role: "admin", isCurrent: false, trustedAt: 200 },
      ],
    });
    const health = await core.handle({ ...list, action: "host_health" }, "web");
    expect(health?.type === "admin.response" && health.health).toEqual({
      helperReady: false, accessibilityGranted: null, localAsrReady: false, lanDirectReady: true,
      relayConnected: false, onlineMobileCount: 1, trustedDeviceCount: 2, pairingLocked: false,
    });
    for (const request of [lock, revoke("app")]) {
      expect(await core.handle(request, "web")).toMatchObject({ ok: false, reasonCode: "FORBIDDEN" });
    }
    expect(await core.handle(revoke("app"), "app")).toMatchObject({ ok: false, reasonCode: "CANNOT_REVOKE_SELF" });
    expect(await core.handle(revoke("missing"), "app")).toMatchObject({ ok: false, reasonCode: "INVALID_TARGET" });
    expect(runtime.onPairingLockChange).not.toHaveBeenCalled();
    expect(runtime.onDeviceRevoked).not.toHaveBeenCalled();

    expect(await core.handle(lock, "app")).toMatchObject({ ok: true, pairingLocked: true });
    expect(runtime.onPairingLockChange).toHaveBeenCalledExactlyOnceWith(true);
    injector.healthState = { helperReady: true, accessibilityGranted: false };
    expect((await core.snapshot({ transport: "lan", callerDeviceId: "app" })).capabilities).toEqual({
      transport: "lan", callerRole: "admin", helperReady: true, accessibilityGranted: false, localAsr: false,
      lanDirect: true, pairingLocked: true, onlineMobileCount: 1, trustedDeviceCount: 2,
    });
    const result = await core.handle(revoke("web"), "app");
    expect(result).toMatchObject({ ok: true, devices: expect.arrayContaining([
      expect.objectContaining({ deviceId: "web", revokedAt: 300 }),
    ]) });
    expect(runtime.onDeviceRevoked).toHaveBeenCalledExactlyOnceWith("web");
    expect(await core.handle(list, "web")).toMatchObject({ ok: false, reasonCode: "UNPAIRED" });
    expect(await core.handle(list, "unknown")).toMatchObject({ ok: false, reasonCode: "UNPAIRED" });
    expect(core.trust.trustedCount()).toBe(1);
  });

  it("blocks room-key holders impersonating an admin deviceId without the matching adminToken", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vpad-token-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    const trustStorePath = join(dir, "trusted-devices.json");
    const core = new DesktopCore({ trustStorePath });
    const adminToken = generateAdminToken();
    const adminTokenHash = hashAdminToken(adminToken);
    core.trust.trust("iphone-admin", { role: "admin", clientType: "ios_app", deviceName: "iPhone", adminTokenHash });
    core.trust.trust("web-member", { role: "member", clientType: "web" });

    // A web client holding the room secretKey spoofs senderId="iphone-admin" without adminToken or with a wrong token.
    expect(await core.handle(lock, "iphone-admin")).toMatchObject({ ok: false, reasonCode: "FORBIDDEN" });
    expect(await core.handle({ ...lock, adminToken: "wrong-token-1234567890" }, "iphone-admin")).toMatchObject({ ok: false, reasonCode: "FORBIDDEN" });
    expect(await core.handle(revoke("web-member"), "iphone-admin")).toMatchObject({ ok: false, reasonCode: "FORBIDDEN" });
    const spoofedList = await core.handle(list, "iphone-admin");
    expect(spoofedList).toMatchObject({ ok: true, canManageDevices: false });
    expect(JSON.stringify(spoofedList)).not.toContain(adminTokenHash);
    expect(JSON.stringify(spoofedList)).not.toContain("adminToken");

    // Persistence keeps adminTokenHash across restarts and enforces it identically.
    const reloaded = new DesktopCore({ trustStorePath });
    expect(await reloaded.handle({ ...lock, adminToken }, "iphone-admin")).toMatchObject({ ok: true, pairingLocked: true, canManageDevices: true });
    expect(await reloaded.handle({ ...revoke("web-member"), adminToken }, "iphone-admin")).toMatchObject({ ok: true, canManageDevices: true });
    expect(reloaded.trust.isRevoked("web-member")).toBe(true);
  });
});

async function relayFixture() {
  const relay = createRelayServer({ port: 0 });
  await once(relay.server, "listening");
  const relayUrl = relay.address()!;
  const pairing = await createPairing();
  const { roomId, roomToken, secretKey } = pairing;
  const keys = await deriveDirectionKeys(secretKey, roomId);
  const core = new DesktopCore();
  const counts: number[] = [];
  const daemon = startDesktopDaemon({
    core, pairing, relayUrl, snapshotIntervalMs: 1000, onMobileCountChange: n => counts.push(n),
  });
  onTestFinished(async () => { await daemon.close(); await relay.close(); });
  await daemon.ready;
  async function connect(deviceId: string) {
    const ws = new WebSocket(relayUrl);
    await once(ws, "open");
    const closed = once(ws, "close");
    const frames = on(ws, "message", { close: ["close"] });
    const next = async () => {
      const frame = await frames.next();
      if (frame.done) throw new Error("Socket closed before expected message");
      return JSON.parse(frame.value[0].toString());
    };
    const replay = new SessionReplayRegistry();
    const receive = async () => decryptEnvelope(await next(), keys["desktop-to-mobile"], replay);
    const sessionNonce = randomSessionNonce();
    let seq = 0;
    const request = async (action: AdminRequest) => {
      ws.send(JSON.stringify(await encryptEnvelope(action, {
        roomId, senderId: deviceId, direction: "mobile-to-desktop", sessionNonce, seq: ++seq,
        key: keys["mobile-to-desktop"],
      })));
      let reply = await receive();
      while (reply.type === "host.snapshot") reply = await receive();
      return reply;
    };
    ws.send(JSON.stringify({ type: "join", roomId, roomToken, role: "mobile", deviceId, callerRole: "admin" }));
    expect(await next()).toMatchObject({ type: "joined", desktopOnline: true });
    return { ws, closed, receive, request };
  }
  return { core, daemon, counts, connect };
}

describe("relay administration and power", () => {
  it("polls only while a mobile is online and permits manual refresh even in an empty room", async () => {
    // Only advance interval ticks. HTTP, WebSocket, crypto and close events remain asynchronous.
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    onTestFinished(() => { vi.useRealTimers(); });
    const { core, daemon, connect, counts } = await relayFixture();
    const scan = vi.spyOn(core, "snapshot");
    await vi.advanceTimersByTimeAsync(3000);
    expect(scan).not.toHaveBeenCalled();
    await daemon.pushSnapshot();
    expect(scan).toHaveBeenCalledOnce();
    const mobile = await connect("web");
    expect(await mobile.receive()).toMatchObject({
      type: "host.snapshot", capabilities: { onlineMobileCount: 1, transport: "relay", callerRole: "member" },
    });
    expect(daemon.getMobileCount()).toBe(1);
    await daemon.pushSnapshot();
    scan.mockClear();
    await vi.advanceTimersByTimeAsync(1000);
    expect(scan).toHaveBeenCalledOnce();
    mobile.ws.close();
    await mobile.closed;
    await vi.waitFor(() => expect(daemon.getMobileCount()).toBe(0));
    expect(counts).toEqual([0, 1, 0]);
    scan.mockClear();
    await vi.advanceTimersByTimeAsync(3000);
    expect(scan).not.toHaveBeenCalled();
  });

  it("locks out new QR holders, enrolls members after unlock and disconnects a revoked peer", async () => {
    const { core, daemon, connect } = await relayFixture();
    daemon.setPairingLocked(true);
    expect(daemon.isPairingLocked()).toBe(true);
    const blocked = await connect("web");
    expect((await blocked.closed)[0]).toBe(1008);
    expect(core.trust.isTrusted("web")).toBe(false);
    daemon.setPairingLocked(false);
    const web = await connect("web");
    expect(await web.request(lock)).toMatchObject({ type: "admin.response", ok: false, reasonCode: "FORBIDDEN" });
    expect(core.trust.getRole("web")).toBe("member");
    core.trust.trust("app", { role: "admin", clientType: "ios_app" });
    const app = await connect("app");
    expect(await app.receive()).toMatchObject({ capabilities: { callerRole: "admin", onlineMobileCount: 2 } });
    expect(await app.request(lock)).toMatchObject({ ok: true, requestId: "lock", pairingLocked: true });
    expect(daemon.isPairingLocked()).toBe(true);
    // Existing members keep read access. No reply to the admin may land in this phone's inbox.
    expect(await web.request(list)).toMatchObject({ ok: true, requestId: "list", pairingLocked: true });
    expect(await app.request(revoke("web"))).toMatchObject({ type: "admin.response", ok: true, action: "revoke_device" });
    expect((await web.closed)[0]).toBe(1008);
    expect(core.trust.isRevoked("web")).toBe(true);
    await vi.waitFor(() => expect(daemon.getMobileCount()).toBe(1));
  });
});
