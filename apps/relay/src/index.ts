import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import { isIP } from "node:net";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { MAX_RELAY_FRAME_BYTES, PROTOCOL_VERSION, deriveRoomToken, relayDisconnectSchema, relayJoinSchema } from "@vpad/protocol";

export type RelayRole = "desktop" | "mobile";
export interface RelayOptions {
  port?: number;
  host?: string;
  maxMobiles?: number;
  maxRooms?: number;
  maxConnections?: number;
  maxConnectionsPerIp?: number;
  /** Enable only behind a proxy which overwrites X-Forwarded-For. */
  trustProxy?: boolean;
  maxFrameBytes?: number;
  rateLimitPerSecond?: number;
  burstLimit?: number;
  idleRoomMs?: number;
  heartbeatMs?: number;
  joinTimeoutMs?: number;
  logger?: (event: string, details?: Record<string, unknown>) => void;
}

interface Client {
  ws: WebSocket;
  role: RelayRole;
  deviceId: string;
  includeMobileIds: boolean;
  joinedAt: number;
  tokens: number;
  lastRefillMs: number;
  alive: boolean;
}

interface Room {
  roomId: string;
  roomToken: string;
  clients: Set<Client>;
  lastActivity: number;
}

export interface RelayServer {
  server: HttpServer;
  wss: WebSocketServer;
  address: () => string | null;
  close: () => Promise<void>;
  rooms: Map<string, Room>;
}

const CLOSE_POLICY = 1008;
export const CLOSE_REPLACED = 4001;

function tokensEqual(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb);
}

function rawToUtf8(data: RawData): string {
  if (typeof data === "string") return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return data.toString("utf8");
}

function rawSize(data: RawData): number {
  if (typeof data === "string") return Buffer.byteLength(data);
  if (Array.isArray(data)) return data.reduce((sum, buf) => sum + buf.byteLength, 0);
  return data.byteLength;
}

function sendJson(ws: WebSocket, value: unknown): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(value));
}

function clientIp(req: IncomingMessage, trustProxy: boolean): string {
  const remote = req.socket.remoteAddress ?? "unknown";
  if (!trustProxy) return remote;
  const header = req.headers["x-forwarded-for"];
  const first = (Array.isArray(header) ? header[0] : header)?.split(",", 1)[0]?.trim();
  if (!first || !isIP(first) || first.includes("%")) return remote;
  // Keep equivalent IPv6 spellings in one quota bucket.
  return isIP(first) === 6 ? new URL(`http://[${first}]`).hostname : first;
}

function onlineMobileIds(room: Room): string[] {
  return [...room.clients]
    .filter((entry) => entry.role === "mobile" && entry.ws.readyState === WebSocket.OPEN)
    .map((entry) => entry.deviceId);
}

function notifyDesktop(room: Room, mobileDeviceIds = onlineMobileIds(room)): void {
  for (const entry of room.clients) {
    if (entry.role === "desktop") {
      sendJson(entry.ws, {
        type: "peer.status",
        role: "mobile",
        online: mobileDeviceIds.length > 0,
        mobileCount: mobileDeviceIds.length,
        ...(entry.includeMobileIds ? { mobileDeviceIds } : {}),
      });
    }
  }
}

function removeClient(room: Room, client: Client): void {
  // A replacement, heartbeat timeout or explicit kick may precede the close event.
  if (!room.clients.delete(client)) return;
  room.lastActivity = Date.now();
  if (client.role === "mobile") notifyDesktop(room);
  else if (!hasOnlineDesktop(room)) notifyMobilesDesktopState(room, false);
}

function hasOnlineDesktop(room: Room): boolean {
  for (const entry of room.clients) {
    if (entry.role === "desktop" && entry.ws.readyState === WebSocket.OPEN) return true;
  }
  return false;
}

function notifyMobilesDesktopState(room: Room, online: boolean): void {
  const payload = JSON.stringify({ type: "peer.status", role: "desktop", online });
  for (const entry of room.clients) {
    if (entry.role === "mobile" && entry.ws.readyState === WebSocket.OPEN) {
      entry.ws.send(payload);
    }
  }
}

export function createRelayServer(options: RelayOptions = {}): RelayServer {
  const maxFrameBytes = options.maxFrameBytes ?? MAX_RELAY_FRAME_BYTES;
  const maxMobiles = options.maxMobiles ?? 2;
  const maxRooms = options.maxRooms ?? 500;
  const maxConnections = options.maxConnections ?? 1000;
  const maxConnectionsPerIp = options.maxConnectionsPerIp ?? 20;
  let connections = 0;
  const connectionsByIp = new Map<string, number>();
  const rate = options.rateLimitPerSecond ?? 20;
  const burst = Math.max(options.burstLimit ?? Math.max(rate, 40), 1);
  const idleRoomMs = options.idleRoomMs ?? 10 * 60_000;
  const heartbeatMs = options.heartbeatMs ?? 15_000;
  const joinTimeoutMs = options.joinTimeoutMs ?? 10_000;
  const rooms = new Map<string, Room>();
  const server = createServer((req, res) => {
    if (req.url === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, protocolVersion: PROTOCOL_VERSION }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const wss = new WebSocketServer({ server, maxPayload: maxFrameBytes });
  server.on("error", () => {
    /* callers can inspect server errors without leaking data */
  });

  const cleanup = setInterval(() => {
    const now = Date.now();
    for (const [id, room] of rooms) {
      if (now - room.lastActivity > idleRoomMs) {
        for (const client of room.clients) client.ws.close(1001, "room idle");
        room.clients.clear();
        rooms.delete(id);
      }
    }
  }, Math.min(idleRoomMs, 30_000));
  cleanup.unref?.();

  // Detect half-open / sleeping TCP sockets promptly so reconnects never hit DESKTOP_EXISTS or MOBILE_LIMIT.
  const heartbeat = setInterval(() => {
    for (const room of rooms.values()) {
      for (const entry of [...room.clients]) {
        if (!entry.alive) {
          removeClient(room, entry);
          entry.ws.terminate();
          continue;
        }
        entry.alive = false;
        try {
          entry.ws.ping();
        } catch {
          removeClient(room, entry);
          entry.ws.terminate();
        }
      }
    }
  }, heartbeatMs);
  heartbeat.unref?.();

  wss.on("connection", (ws, req) => {
    ws.on("error", () => {
      /* never log plaintext or frame payload */
    });
    const ip = clientIp(req, options.trustProxy ?? false);
    const ipCount = connectionsByIp.get(ip) ?? 0;
    if (connections >= maxConnections || ipCount >= maxConnectionsPerIp) {
      sendJson(ws, { type: "error", code: "TOO_MANY_CONNECTIONS" });
      ws.close(CLOSE_POLICY, "too many connections");
      return;
    }
    // Count every accepted socket, including clients still waiting to join.
    connections += 1;
    connectionsByIp.set(ip, ipCount + 1);
    let client: Client | undefined;
    let room: Room | undefined;

    const joinTimer = setTimeout(() => {
      if (!client && ws.readyState === WebSocket.OPEN) {
        ws.close(CLOSE_POLICY, "join timeout");
      }
    }, joinTimeoutMs);
    joinTimer.unref?.();

    ws.on("pong", () => {
      if (client) {
        client.alive = true;
        if (room) room.lastActivity = Date.now();
      }
    });

    ws.on("message", (data) => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (client) client.alive = true;
      if (rawSize(data) > maxFrameBytes) {
        ws.close(1009, "frame too large");
        return;
      }
      const text = rawToUtf8(data);
      let parsed: Record<string, unknown> | undefined;
      try {
        const candidate = JSON.parse(text) as unknown;
        if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
          parsed = candidate as Record<string, unknown>;
        }
      } catch {
        parsed = undefined;
      }
      if (!parsed) {
        ws.close(CLOSE_POLICY, "invalid json");
        return;
      }

      if (!client) {
        const join = relayJoinSchema.safeParse(parsed);
        if (!join.success) {
          ws.close(CLOSE_POLICY, "join required");
          return;
        }
        const { roomId, roomToken, role, deviceId } = join.data;
        room = rooms.get(roomId);
        if (!room && role !== "desktop") {
          sendJson(ws, { type: "error", code: "DESKTOP_REQUIRED" });
          ws.close(CLOSE_POLICY, "desktop required");
          return;
        }
        if (!room) {
          if (rooms.size >= maxRooms) {
            sendJson(ws, { type: "error", code: "SERVER_BUSY" });
            ws.close(CLOSE_POLICY, "room limit");
            return;
          }
          room = { roomId, roomToken, clients: new Set(), lastActivity: Date.now() };
          rooms.set(roomId, room);
        }
        if (!tokensEqual(room.roomToken, roomToken)) {
          sendJson(ws, { type: "error", code: "ROOM_TOKEN_INVALID" });
          ws.close(CLOSE_POLICY, "invalid room token");
          return;
        }

        // If the exact same authenticated (role, deviceId) reconnects, evict the stale socket with code 4001
        // so the replaced tab knows not to enter a reconnect ping-pong loop.
        for (const existing of [...room.clients]) {
          if (existing.role === role && existing.deviceId === deviceId) {
            room.clients.delete(existing);
            existing.ws.close(CLOSE_REPLACED, "replaced by reconnect");
          }
        }

        if (role === "desktop" && [...room.clients].some((entry) => entry.role === "desktop")) {
          sendJson(ws, { type: "error", code: "DESKTOP_EXISTS" });
          ws.close(CLOSE_POLICY, "desktop exists");
          return;
        }
        if (role === "mobile" && [...room.clients].filter((entry) => entry.role === "mobile").length >= maxMobiles) {
          sendJson(ws, { type: "error", code: "MOBILE_LIMIT" });
          ws.close(CLOSE_POLICY, "mobile limit");
          return;
        }
        clearTimeout(joinTimer);
        const now = Date.now();
        const includeMobileIds = role === "desktop" && join.data.includeMobileIds === true;
        client = { ws, role, deviceId, includeMobileIds, joinedAt: now, tokens: burst, lastRefillMs: now, alive: true };
        room.clients.add(client);
        room.lastActivity = now;
        const mobileDeviceIds = onlineMobileIds(room);
        sendJson(ws, {
          type: "joined",
          roomId,
          protocolVersion: PROTOCOL_VERSION,
          desktopOnline: hasOnlineDesktop(room),
          mobileCount: mobileDeviceIds.length,
          ...(includeMobileIds ? { mobileDeviceIds } : {}),
        });
        if (role === "desktop") {
          notifyMobilesDesktopState(room, true);
        } else {
          notifyDesktop(room, mobileDeviceIds);
        }
        return;
      }

      if (!room || !room.clients.has(client)) return;
      const now = Date.now();
      const elapsedSec = Math.max(0, (now - client.lastRefillMs) / 1000);
      client.tokens = Math.min(burst, client.tokens + elapsedSec * rate);
      client.lastRefillMs = now;
      if (client.tokens < 1) {
        sendJson(ws, { type: "error", code: "RATE_LIMITED" });
        return;
      }
      client.tokens -= 1;
      room.lastActivity = now;

      if (parsed.type === "peer.disconnect" && client.role === "desktop") {
        const request = relayDisconnectSchema.safeParse(parsed);
        if (request.success) {
          for (const peer of room.clients) {
            if (peer.role === "mobile" && peer.deviceId === request.data.deviceId) {
              removeClient(room, peer);
              peer.ws.close(CLOSE_POLICY, "device disconnected");
            }
          }
          return;
        }
      }
      // Validate opaque ciphertext envelope metadata and bind senderId + direction to authenticated client role.
      const expectedDirection = client.role === "desktop" ? "desktop-to-mobile" : "mobile-to-desktop";
      if (
        parsed.type !== undefined ||
        (parsed.targetDeviceId !== undefined &&
          (client.role !== "desktop" || typeof parsed.targetDeviceId !== "string" || !parsed.targetDeviceId)) ||
        parsed.version !== PROTOCOL_VERSION ||
        parsed.roomId !== room.roomId ||
        parsed.direction !== expectedDirection ||
        parsed.senderId !== client.deviceId ||
        typeof parsed.sessionNonce !== "string" ||
        !parsed.sessionNonce ||
        !Number.isSafeInteger(parsed.seq) ||
        typeof parsed.iv !== "string" ||
        typeof parsed.ciphertext !== "string"
      ) {
        sendJson(ws, { type: "error", code: "INVALID_ENVELOPE" });
        return;
      }

      // Route strictly across opposite roles (mobile -> desktop only, desktop -> mobiles only) to prevent cross-phone leakage.
      const targetRole: RelayRole = client.role === "desktop" ? "mobile" : "desktop";
      for (const peer of room.clients) {
        if (parsed.targetDeviceId !== undefined && peer.deviceId !== parsed.targetDeviceId) continue;
        if (peer !== client && peer.role === targetRole && peer.ws.readyState === WebSocket.OPEN) {
          peer.ws.send(text);
        }
      }
    });

    ws.once("close", () => {
      clearTimeout(joinTimer);
      connections -= 1;
      const remaining = (connectionsByIp.get(ip) ?? 1) - 1;
      if (remaining > 0) connectionsByIp.set(ip, remaining);
      else connectionsByIp.delete(ip);
      if (client && room) removeClient(room, client);
    });
  });

  const listenHost = options.host ?? "127.0.0.1";
  if (options.port !== undefined) server.listen(options.port, listenHost);
  return {
    server,
    wss,
    rooms,
    address: () => {
      const address = server.address();
      return address && typeof address !== "string" ? `ws://${listenHost}:${address.port}` : null;
    },
    close: async () => {
      clearInterval(cleanup);
      clearInterval(heartbeat);
      for (const socket of wss.clients) socket.close();
      rooms.clear();
      await new Promise<void>((resolve) => wss.close(() => server.close(() => resolve())));
    },
  };
}

export async function createRoomToken(roomId: string, secretKey: Uint8Array | string): Promise<string> {
  return deriveRoomToken(roomId, secretKey);
}

export const RELAY_PACKAGE_READY = PROTOCOL_VERSION;
