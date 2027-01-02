import { createHash, timingSafeEqual } from "node:crypto";
import type { Server } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { MAX_RELAY_FRAME_BYTES, PROTOCOL_VERSION, relayJoinSchema, type EncryptedEnvelope } from "@vpad/protocol";
import type { DesktopCore } from "./index.js";
import type { LanPairingOptions } from "./lan-pairing.js";
import { createDesktopChannel, refreshDelay, snapshotFor, type TransportCredentials } from "./transport.js";

/**
 * Accept only browser origins that can be produced by our local clients.
 *
 * Android Capacitor uses both http(s)://localhost and may include an explicit
 * development port. Keep the matcher deliberately literal so user-info,
 * alternate hostnames, paths and suffix tricks such as localhost.evil.com are
 * rejected before the WebSocket upgrade is handed to ws.
 */
export function allowedOrigin(value?: string): boolean {
  if (value === undefined || value === "capacitor://localhost" || value === "ionic://localhost") return true;
  const match = /^https?:\/\/localhost(?::([1-9][0-9]{0,4}))?$/.exec(value)
    ?? /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(value);
  if (!match) return false;
  const port = match[1];
  return port === undefined || (Number(port) >= 1 && Number(port) <= 65535);
}

function equal(a: string, b: string) {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

interface Phone {
  socket: WebSocket;
  channel: ReturnType<typeof createDesktopChannel>;
  alive: boolean;
  lastSnapshot?: string;
  lastSent?: number;
}

export function mountLanDirect(
  server: Server, core: DesktopCore, credentials: TransportCredentials, options: LanPairingOptions,
) {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_RELAY_FRAME_BYTES });
  const phones = new Map<string, Phone>();
  let closed = false;
  let pending: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  const getMobileCount = () => phones.size;

  function changed() {
    if (phones.size && !timer) {
      timer = setInterval(() => void pushSnapshot(false).catch(() => undefined), options.snapshotIntervalMs ?? 5000).unref();
    } else if (!phones.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
    options.onMobileCountChange?.(phones.size);
  }

  function disconnectDevice(id: string) {
    const phone = phones.get(id);
    if (!phone) return;
    phones.delete(id);
    phone.socket.close(1008, "unpaired");
    changed();
    options.onDeviceRevoked?.(id);
  }

  async function collect(force: boolean) {
    if (closed || !phones.size) return;
    const snapshot = await core.snapshot({ transport: "lan" });
    if (closed) return;
    const now = Date.now();
    const sends = [];
    for (const [id, phone] of phones) {
      if (!core.trust.isTrusted(id)) {
        disconnectDevice(id);
        continue;
      }
      const personal = snapshotFor(core, snapshot, id);
      const json = JSON.stringify(personal);
      if (!force && json === phone.lastSnapshot && now - (phone.lastSent ?? 0) < 15_000) continue;
      phone.lastSnapshot = json;
      phone.lastSent = now;
      sends.push(phone.channel.send(personal));
    }
    await Promise.all(sends);
  }

  async function pushSnapshot(force = true) {
    if (!force && pending) return pending;
    const run = () => collect(force);
    const next = pending ? pending.then(run, run) : run();
    pending = next;
    try { await next; } finally { if (pending === next) pending = undefined; }
  }

  const detach = core.attachTransport("lan", { ready: () => !closed, getMobileCount, disconnectDevice });
  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => socket.destroy());
    if (closed || request.url !== "/vpad-lan" || !allowedOrigin(request.headers.origin) || wss.clients.size >= 32) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, ws => wss.emit("connection", ws));
  });

  const heartbeat = setInterval(() => {
    for (const phone of phones.values()) {
      if (!phone.alive) phone.socket.terminate();
      else if (phone.socket.readyState === WebSocket.OPEN) {
        phone.alive = false;
        phone.socket.ping();
      }
    }
  }, 15_000).unref();

  wss.on("connection", (socket) => {
    let id: string | undefined;
    const timeout = setTimeout(() => socket.close(1008, "join timeout"), 10_000).unref();
    socket.on("error", () => { /* Never print private frames. */ });
    socket.on("pong", () => {
      const phone = id && phones.get(id);
      if (phone && phone.socket === socket) phone.alive = true;
    });
    socket.once("close", () => {
      clearTimeout(timeout);
      if (id && phones.get(id)?.socket === socket) {
        phones.delete(id);
        changed();
      }
    });
    socket.on("message", async raw => {
      if (closed || socket.readyState !== WebSocket.OPEN) return;
      try {
        const frame = JSON.parse(raw.toString("utf8"));
        if (!id) {
          const join = relayJoinSchema.safeParse(frame);
          if (!join.success || join.data.role !== "mobile") return socket.close(1008, "join required");
          const { deviceId, roomId, roomToken } = join.data;
          const roomValid = equal(credentials.roomId, roomId);
          const tokenValid = equal(credentials.roomToken, roomToken);
          core.trust.refresh();
          // The room token is visible on the LAN. Never use it to enroll a device.
          if (!roomValid || !tokenValid || !core.trust.isTrusted(deviceId)) return socket.close(1008, "join denied");
          clearTimeout(timeout);
          id = deviceId;
          const previous = phones.get(id);
          const channel = createDesktopChannel(core, credentials, data => {
            if (!closed && phones.get(deviceId)?.socket === socket && socket.readyState === WebSocket.OPEN) socket.send(data);
          });
          phones.set(id, { socket, channel, alive: true });
          previous?.socket.close(4001, "replaced by reconnect");
          changed();
          socket.send(JSON.stringify({
            type: "joined", roomId, protocolVersion: PROTOCOL_VERSION, desktopOnline: true, mobileCount: phones.size,
          }));
          await pushSnapshot(false);
          return;
        }
        const phone = phones.get(id);
        if (!phone || phone.socket !== socket) return;
        const message = await phone.channel.receive(frame as EncryptedEnvelope, id);
        if (closed || phones.get(id) !== phone || socket.readyState !== WebSocket.OPEN) return;
        phone.alive = true;
        const reply = await core.handle(message, id);
        if (reply) await phone.channel.send(reply);
        const delay = refreshDelay(message, reply);
        if (delay !== undefined) setTimeout(() => void pushSnapshot().catch(() => undefined), delay).unref();
      } catch {
        if (!id) socket.close(1008, "invalid join");
        // Reject malformed, wrong-key and replayed frames without echoing details.
      }
    });
  });

  function close() {
    if (closed) return;
    closed = true;
    detach();
    clearInterval(heartbeat);
    clearInterval(timer);
    for (const socket of wss.clients) socket.terminate();
    phones.clear();
    changed();
    wss.close();
  }
  server.once("close", close);
  return { getMobileCount, disconnectDevice, pushSnapshot, close };
}
