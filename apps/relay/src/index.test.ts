import { describe, expect, it, onTestFinished } from "vitest";
import { WebSocket } from "ws";
import { createServer, get } from "node:http";
import { deriveRoomToken, PROTOCOL_VERSION } from "@vpad/protocol";
import { createRelayServer, type RelayOptions } from "./index.js";

const canBind = await new Promise<boolean>((resolve) => {
  const probe = createServer();
  probe.once("error", () => resolve(false));
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(true)));
});

function waitOpen(ws: WebSocket) {
  return new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });
}

function waitMessage(ws: WebSocket) {
  return new Promise<{ text: string; isBinary: boolean }>((resolve) =>
    ws.once("message", (data, isBinary) => resolve({ text: data.toString("utf8"), isBinary })),
  );
}

async function testServer(options: RelayOptions = {}) {
  const relay = createRelayServer({ ...options, port: 0 });
  onTestFinished(() => relay.close());
  await new Promise((resolve) => relay.server.once("listening", resolve));
  return (forwardedFor?: string, autoPong = true) => new WebSocket(relay.address()!, {
    autoPong,
    headers: forwardedFor ? { "x-forwarded-for": forwardedFor } : {},
  });
}

async function readJson(socket: WebSocket) {
  return JSON.parse((await waitMessage(socket)).text);
}

function closeCode(socket: WebSocket) {
  return new Promise<number>((resolve) => socket.once("close", resolve));
}

async function expectRejected(socket: WebSocket, code: string) {
  const [error, closed] = await Promise.all([readJson(socket), closeCode(socket)]);
  expect(error).toEqual({ type: "error", code });
  expect(closed).toBe(1008);
}

async function join(socket: WebSocket, role: "desktop" | "mobile", deviceId: string, roomId = "room", includeMobileIds?: boolean) {
  await waitOpen(socket);
  const pending = readJson(socket);
  socket.send(JSON.stringify({ type: "join", role, deviceId, roomId, roomToken: "test-token", includeMobileIds }));
  return pending;
}

describe.skipIf(!canBind)("relay", () => {
  it("serves /healthz independently of WebSocket capacity", async () => {
    const relay = createRelayServer({ port: 0, maxConnections: 0 });
    onTestFinished(() => relay.close());
    await new Promise((resolve) => relay.server.once("listening", resolve));
    const url = relay.address()!.replace("ws:", "http:") + "/healthz";
    const result = await new Promise<{ status: number | undefined; text: string }>((resolve, reject) => {
      get(url, { agent: false }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (data) => { text += data; });
        res.once("end", () => resolve({ status: res.statusCode, text }));
        res.once("error", reject);
      }).once("error", reject);
    });
    expect(result.status).toBe(200);
    expect(JSON.parse(result.text)).toEqual({ ok: true, protocolVersion: PROTOCOL_VERSION });
  });

  it("counts unjoined sockets toward the global limit across IPs", async () => {
    const connect = await testServer({ maxConnections: 1, trustProxy: true });
    await waitOpen(connect("192.0.2.1"));
    await expectRejected(connect("192.0.2.2"), "TOO_MANY_CONNECTIONS");
  });

  it("ignores forwarded headers by default and releases IP quota after close", async () => {
    const connect = await testServer({ maxConnectionsPerIp: 1 });
    const first = connect("192.0.2.1");
    await waitOpen(first);
    await expectRejected(connect("192.0.2.2"), "TOO_MANY_CONNECTIONS");
    const closed = closeCode(first);
    first.close();
    await closed;
    expect(await join(connect("192.0.2.3"), "desktop", "desk")).toMatchObject({ type: "joined" });
  });

  it("uses only the first forwarded IP when trustProxy is explicitly enabled", async () => {
    const connect = await testServer({ maxConnectionsPerIp: 1, trustProxy: true });
    await waitOpen(connect("192.0.2.1, 192.0.2.5"));
    await waitOpen(connect("192.0.2.2, 192.0.2.5"));
    await expectRejected(connect("192.0.2.1, 192.0.2.6"), "TOO_MANY_CONNECTIONS");
  });

  it("blocks new rooms at capacity while still admitting peers in an existing room", async () => {
    const connect = await testServer({ maxRooms: 1 });
    const desktop = connect();
    const joined = await join(desktop, "desktop", "desk");
    expect(joined).toMatchObject({ type: "joined", mobileCount: 0 });
    expect(joined).not.toHaveProperty("mobileDeviceIds");
    const extra = connect();
    const closed = closeCode(extra);
    expect(await join(extra, "desktop", "desk2", "other")).toEqual({ type: "error", code: "SERVER_BUSY" });
    expect(await closed).toBe(1008);
    const status = readJson(desktop);
    expect(await join(connect(), "mobile", "phone")).toMatchObject({ type: "joined", mobileCount: 1 });
    expect(await status).toEqual({ type: "peer.status", role: "mobile", online: true, mobileCount: 1 });
  });

  it("reports accurate counts on join, replacement, graceful close and heartbeat timeout", async () => {
    const connect = await testServer({ heartbeatMs: 150 });
    const desktop = connect();
    expect(await join(desktop, "desktop", "desk", "room", true)).toMatchObject({ mobileCount: 0, mobileDeviceIds: [] });
    const first = connect();
    const one = readJson(desktop);
    const joined = await join(first, "mobile", "m1", "room", true);
    expect(joined).toMatchObject({ type: "joined", mobileCount: 1 });
    expect(joined).not.toHaveProperty("mobileDeviceIds");
    expect(await one).toMatchObject({ type: "peer.status", role: "mobile", online: true, mobileCount: 1 });

    const replacement = connect();
    const oldClosed = closeCode(first);
    const replaced = readJson(desktop);
    expect(await join(replacement, "mobile", "m1")).toMatchObject({ mobileCount: 1 });
    expect(await oldClosed).toBe(4001);
    expect(await replaced).toMatchObject({ mobileCount: 1, online: true });

    const two = readJson(desktop);
    expect(await join(connect(undefined, false), "mobile", "m2")).toMatchObject({ mobileCount: 2 });
    expect(await two).toMatchObject({ mobileCount: 2, online: true, mobileDeviceIds: ["m1", "m2"] });
    const remaining = readJson(desktop);
    replacement.close();
    expect(await remaining).toMatchObject({ mobileCount: 1, online: true, mobileDeviceIds: ["m2"] });
    expect(await readJson(desktop)).toMatchObject({ mobileCount: 0, online: false, mobileDeviceIds: [] });
  });

  it("allows only desktop to target a peer or disconnect it, never forwarding fake control frames", async () => {
    const connect = await testServer();
    const desktop = connect();
    await join(desktop, "desktop", "desk", "room", true);
    const first = connect();
    await Promise.all([join(first, "mobile", "m1"), readJson(desktop)]);
    const second = connect();
    await Promise.all([join(second, "mobile", "m2"), readJson(desktop)]);

    const envelope = {
      version: "1.0.0-draft", roomId: "room", direction: "mobile-to-desktop", senderId: "m1",
      sessionNonce: "nonce", seq: 1, iv: "iv", ciphertext: "opaque",
    };
    for (const extra of [
      { type: "peer.disconnect", deviceId: "m2" },
      { type: "peer.status", role: "mobile", online: false },
      { type: "joined", mobileCount: 99 },
      { targetDeviceId: "desk" },
    ]) {
      const error = readJson(first);
      first.send(JSON.stringify({ ...envelope, ...extra }));
      expect(await error).toEqual({ type: "error", code: "INVALID_ENVELOPE" });
    }
    const toFirst = readJson(first);
    const toSecond = readJson(second);
    for (const targetDeviceId of ["m1", "m2"]) {
      desktop.send(JSON.stringify({ ...envelope, direction: "desktop-to-mobile", senderId: "desk", targetDeviceId }));
    }
    expect(await toFirst).toMatchObject({ targetDeviceId: "m1" });
    expect(await toSecond).toMatchObject({ targetDeviceId: "m2" });
    const kicked = closeCode(second);
    const status = readJson(desktop);
    desktop.send(JSON.stringify({ type: "peer.disconnect", deviceId: "m2" }));
    expect(await kicked).toBe(1008);
    expect(await status).toMatchObject({ mobileCount: 1, mobileDeviceIds: ["m1"] });
  });

  it("validates token, enforces senderId/role routing, and forwards UTF-8 text frames without cross-mobile leak", async () => {
    const relay = createRelayServer({ port: 0, rateLimitPerSecond: 10 });
    await new Promise((resolve) => relay.server.once("listening", resolve));
    const port = (relay.server.address() as { port: number }).port;
    const token = await deriveRoomToken("room", new Uint8Array(32).fill(2));

    const desktop = new WebSocket(`ws://127.0.0.1:${port}`);
    const mobile1 = new WebSocket(`ws://127.0.0.1:${port}`);
    const mobile2 = new WebSocket(`ws://127.0.0.1:${port}`);
    await Promise.all([waitOpen(desktop), waitOpen(mobile1), waitOpen(mobile2)]);

    desktop.send(JSON.stringify({ type: "join", roomId: "room", roomToken: token, role: "desktop", deviceId: "d" }));
    await waitMessage(desktop);
    mobile1.send(JSON.stringify({ type: "join", roomId: "room", roomToken: token, role: "mobile", deviceId: "m1" }));
    mobile2.send(JSON.stringify({ type: "join", roomId: "room", roomToken: token, role: "mobile", deviceId: "m2" }));
    await Promise.all([waitMessage(mobile1), waitMessage(mobile2)]);

    // Desktop -> mobiles
    const opaque = JSON.stringify({
      version: "1.0.0-draft",
      roomId: "room",
      direction: "desktop-to-mobile",
      senderId: "d",
      sessionNonce: "n-d",
      seq: 1,
      iv: "iv",
      ciphertext: "ciphertext",
    });
    const r1 = waitMessage(mobile1);
    const r2 = waitMessage(mobile2);
    desktop.send(opaque);
    const [f1, f2] = await Promise.all([r1, r2]);
    expect(f1.isBinary).toBe(false);
    expect(f1.text).toBe(opaque);
    expect(f2.text).toBe(opaque);

    // Spoofed senderId from mobile1 must be rejected
    const spoofErr = waitMessage(mobile1);
    mobile1.send(
      JSON.stringify({
        version: "1.0.0-draft",
        roomId: "room",
        direction: "mobile-to-desktop",
        senderId: "m2",
        sessionNonce: "n-m1",
        seq: 1,
        iv: "iv",
        ciphertext: "ciphertext",
      }),
    );
    expect((await spoofErr).text).toContain("INVALID_ENVELOPE");

    // Legitimate mobile1 -> desktop must NOT leak to mobile2
    let mobile2Leaked = false;
    mobile2.once("message", () => {
      mobile2Leaked = true;
    });
    const toDesk = waitMessage(desktop);
    const m1Frame = JSON.stringify({
      version: "1.0.0-draft",
      roomId: "room",
      direction: "mobile-to-desktop",
      senderId: "m1",
      sessionNonce: "n-m1",
      seq: 1,
      iv: "iv",
      ciphertext: "ciphertext",
    });
    mobile1.send(m1Frame);
    expect((await toDesk).text).toBe(m1Frame);
    await new Promise((r) => setTimeout(r, 40));
    expect(mobile2Leaked).toBe(false);

    desktop.close();
    mobile1.close();
    mobile2.close();
    await relay.close();
  });

  it("rejects wrong token and enforces token-bucket rate limits", async () => {
    const relay = createRelayServer({ port: 0, maxFrameBytes: 512, rateLimitPerSecond: 1, burstLimit: 1 });
    await new Promise((resolve) => relay.server.once("listening", resolve));
    const port = (relay.server.address() as { port: number }).port;
    const first = new WebSocket(`ws://127.0.0.1:${port}`);
    const second = new WebSocket(`ws://127.0.0.1:${port}`);
    await Promise.all([waitOpen(first), waitOpen(second)]);

    const token = await deriveRoomToken("r", new Uint8Array(32).fill(3));
    first.send(JSON.stringify({ type: "join", roomId: "r", roomToken: token, role: "desktop", deviceId: "d" }));
    await waitMessage(first);

    const error = waitMessage(second);
    second.send(JSON.stringify({ type: "join", roomId: "r", roomToken: "bad", role: "mobile", deviceId: "m" }));
    expect((await error).text).toContain("ROOM_TOKEN_INVALID");

    const env1 = JSON.stringify({
      version: "1.0.0-draft",
      roomId: "r",
      direction: "desktop-to-mobile",
      senderId: "d",
      sessionNonce: "n",
      seq: 1,
      iv: "a",
      ciphertext: "b",
    });
    const env2 = JSON.stringify({
      version: "1.0.0-draft",
      roomId: "r",
      direction: "desktop-to-mobile",
      senderId: "d",
      sessionNonce: "n",
      seq: 2,
      iv: "a",
      ciphertext: "b",
    });
    const rateLimited = waitMessage(first);
    first.send(env1);
    first.send(env2);
    expect((await rateLimited).text).toContain("RATE_LIMITED");

    first.close();
    second.close();
    await relay.close();
  });

  it("evicts stale socket when the same deviceId reconnects and closes idle unjoined sockets", async () => {
    const relay = createRelayServer({ port: 0, joinTimeoutMs: 120, maxMobiles: 1 });
    await new Promise((resolve) => relay.server.once("listening", resolve));
    const port = (relay.server.address() as { port: number }).port;
    const token = await deriveRoomToken("r-reconn", new Uint8Array(32).fill(5));

    // Unjoined socket must be closed by joinTimeoutMs
    const idle = new WebSocket(`ws://127.0.0.1:${port}`);
    await waitOpen(idle);
    const closedCode = await new Promise<number>((res) => idle.once("close", (code) => res(code)));
    expect(closedCode).toBe(1008);

    // Same desktop deviceId reconnecting replaces old socket instead of failing with DESKTOP_EXISTS
    const d1 = new WebSocket(`ws://127.0.0.1:${port}`);
    await waitOpen(d1);
    d1.send(JSON.stringify({ type: "join", roomId: "r-reconn", roomToken: token, role: "desktop", deviceId: "mac-1" }));
    expect((await waitMessage(d1)).text).toContain('"joined"');

    const d1Closed = new Promise<number>((res) => d1.once("close", (code) => res(code)));
    const d2 = new WebSocket(`ws://127.0.0.1:${port}`);
    await waitOpen(d2);
    d2.send(JSON.stringify({ type: "join", roomId: "r-reconn", roomToken: token, role: "desktop", deviceId: "mac-1" }));
    expect((await waitMessage(d2)).text).toContain('"joined"');
    expect(await d1Closed).toBe(4001);

    // Same mobile deviceId reconnecting replaces old socket with 4001 (prevents tab reconnect ping-pong)
    const m1 = new WebSocket(`ws://127.0.0.1:${port}`);
    await waitOpen(m1);
    m1.send(JSON.stringify({ type: "join", roomId: "r-reconn", roomToken: token, role: "mobile", deviceId: "iphone-1" }));
    expect((await waitMessage(m1)).text).toContain('"joined"');

    const m1Closed = new Promise<number>((res) => m1.once("close", (code) => res(code)));
    const m2 = new WebSocket(`ws://127.0.0.1:${port}`);
    await waitOpen(m2);
    m2.send(JSON.stringify({ type: "join", roomId: "r-reconn", roomToken: token, role: "mobile", deviceId: "iphone-1" }));
    expect((await waitMessage(m2)).text).toContain('"joined"');
    expect(await m1Closed).toBe(4001);

    // Desktop disconnecting immediately notifies mobile peer.status desktop online=false
    const offlineNotice = waitMessage(m2);
    d2.close();
    const noticeText = (await offlineNotice).text;
    expect(noticeText).toContain('"peer.status"');
    expect(noticeText).toContain('"online":false');

    m2.close();
    await relay.close();
  });
});
