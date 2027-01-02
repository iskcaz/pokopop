import { WebSocket } from "ws";
import {
  MAX_RELAY_FRAME_BYTES, relayDisconnectSchema, relayJoinSchema, type EncryptedEnvelope, type HostSnapshot,
} from "@vpad/protocol";
import { createDesktopChannel, refreshDelay, snapshotFor } from "./transport.js";
import type { DesktopCore } from "./index.js";
import { DEFAULT_PAIRING_WINDOW_MS, type PairingCredentials } from "./pairing.js";

export interface DesktopDaemonOptions {
  core: DesktopCore;
  pairing: PairingCredentials;
  relayUrl: string;
  /** Auto-trust new mobile devices holding the QR room key within pairing window unless explicitly revoked. */
  autoTrustQrHolders?: boolean;
  snapshotIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  onMobileCountChange?: (count: number) => void;
  onStatus?: (event: string) => void;
}

export interface DesktopDaemonHandle {
  ready: Promise<void>;
  getMobileCount(): number;
  isConnected(): boolean;
  canEnroll(): boolean;
  disconnectDevice(deviceId: string): void;
  setPairingLocked(locked: boolean): void;
  isPairingLocked(): boolean;
  pushSnapshot: (force?: boolean) => Promise<void>;
  close: () => Promise<void>;
}

export function startDesktopDaemon(options: DesktopDaemonOptions): DesktopDaemonHandle {
  const { core, pairing, relayUrl } = options;
  const autoTrustQrHolders = options.autoTrustQrHolders ?? true;
  const snapshotIntervalMs = options.snapshotIntervalMs ?? 5000;
  const heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 45_000;
  const reconnectBaseMs = options.reconnectBaseMs ?? 500;
  const reconnectMaxMs = options.reconnectMaxMs ?? 10_000;
  let effectivePairingExpiry = pairing.expiresAt;

  let relayMobileCount = 0;
  let mobileIds: string[] | undefined;
  let connected = false;
  let channel: ReturnType<typeof createDesktopChannel>;
  let ws: WebSocket | undefined;
  let closed = false;
  let initialSettled = false;
  let reconnectAttempt = 0;
  let timer: ReturnType<typeof setInterval> | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingSnapshot: Promise<boolean> | undefined;
  let lastSnapshot: HostSnapshot | undefined;
  let lastSnapshotCapturedAt = 0;
  let lastSnapshotJson = "";
  let lastSnapshotSentAt = 0;

  function updatePresence(frame: Record<string, unknown>) {
    const { mobileCount, mobileDeviceIds, online } = frame;
    mobileIds = Array.isArray(mobileDeviceIds) && mobileDeviceIds.length === mobileCount &&
      mobileDeviceIds.every(id => relayJoinSchema.shape.deviceId.safeParse(id).success)
      ? mobileDeviceIds : undefined;
    relayMobileCount = typeof mobileCount === "number" && Number.isSafeInteger(mobileCount) && mobileCount >= 0
      ? mobileCount : online === true ? 1 : 0;
    options.onMobileCountChange?.(relayMobileCount);
  }

  function disconnectDevice(deviceId: string) {
    if (connected && ws?.readyState === WebSocket.OPEN && mobileIds?.includes(deviceId)) {
      ws.send(JSON.stringify(relayDisconnectSchema.parse({ type: "peer.disconnect", deviceId })));
    }
  }
  const getMobileCount = () => relayMobileCount;
  const isConnected = () => connected;
  const detach = core.attachTransport("relay", { ready: isConnected, getMobileCount, disconnectDevice });

  function canEnroll() {
    return autoTrustQrHolders && !core.isPairingLocked() &&
      (!core.trust.hasRecords() || Date.now() <= effectivePairingExpiry);
  }

  async function sendSnapshot(snapshot: HostSnapshot) {
    core.trust.refresh();
    if (!mobileIds) {
      // The deployed v1 client has a strict capabilities schema. Its relay
      // cannot address individual devices, so only send the original shape.
      const { localAsr, localAsrEngine } = snapshot.capabilities ?? {};
      await channel.send({ ...snapshot, capabilities: { localAsr, localAsrEngine } });
      return;
    }
    const sends: Promise<void>[] = [];
    for (const id of mobileIds) {
      if (core.trust.isRevoked(id) || (!core.trust.isTrusted(id) && !canEnroll())) {
        disconnectDevice(id);
        continue;
      }
      sends.push(channel.send(snapshotFor(core, snapshot, id), id));
    }
    await Promise.all(sends);
  }

  const collectSnapshot = async (force: boolean, target: WebSocket): Promise<boolean> => {
    if (closed || ws !== target || target.readyState !== WebSocket.OPEN) return false;
    const snap = await core.snapshot();
    if (closed || ws !== target || target.readyState !== WebSocket.OPEN) return false;
    snap.capabilities = { ...snap.capabilities, transport: "relay" };
    const serialized = JSON.stringify(snap);
    const now = Date.now();
    lastSnapshot = snap;
    lastSnapshotCapturedAt = now;
    if (!force && serialized === lastSnapshotJson && now - lastSnapshotSentAt < 15_000) {
      return true;
    }
    lastSnapshotJson = serialized;
    lastSnapshotSentAt = now;
    await sendSnapshot(snap);
    return !closed && ws === target && target.readyState === WebSocket.OPEN;
  };

  // A slow pre-action AX scan must not overwrite a newer post-action result.
  // Skip overlapping polls, but always take a fresh sample for a forced refresh.
  const pushSnapshot = async (force = true, target = ws): Promise<boolean> => {
    if (closed || !target || ws !== target || target.readyState !== WebSocket.OPEN) return false;
    if (!force && pendingSnapshot) return pendingSnapshot;
    const run = () => collectSnapshot(force, target);
    const pending = pendingSnapshot ? pendingSnapshot.then(run, run) : run();
    pendingSnapshot = pending;
    try {
      return await pending;
    } finally {
      if (pendingSnapshot === pending) pendingSnapshot = undefined;
    }
  };

  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const scheduleReconnect = () => {
    if (closed || reconnectTimer) return;
    const delay = Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** reconnectAttempt);
    reconnectAttempt += 1;
    // Keep reconnectTimer ref'd so the Node process stays alive across transient disconnects/sleep until close() is called.
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (!closed) connect();
    }, delay);
  };

  const connect = () => {
    if (closed) return;
    const socket = new WebSocket(relayUrl, { maxPayload: MAX_RELAY_FRAME_BYTES });
    ws = socket;
    pendingSnapshot = undefined;
    const currentChannel = createDesktopChannel(core, pairing, data => {
      if (!closed && ws === socket && socket.readyState === WebSocket.OPEN) socket.send(data);
    });
    channel = currentChannel;
    let joinedThisSocket = false;
    let lastServerActivity = Date.now();

    socket.on("error", (err) => {
      if (!initialSettled) {
        initialSettled = true;
        rejectReady(err instanceof Error ? err : new Error(String(err)));
      }
    });

    socket.on("ping", () => {
      lastServerActivity = Date.now();
    });
    socket.on("pong", () => {
      lastServerActivity = Date.now();
    });

    socket.on("open", () => {
      if (ws !== socket) return;
      lastServerActivity = Date.now();
      socket.send(
        JSON.stringify({
          type: "join",
          roomId: pairing.roomId,
          roomToken: pairing.roomToken,
          role: "desktop",
          deviceId: core.hostId,
          includeMobileIds: true,
        }),
      );
    });

    socket.on("message", async (raw) => {
      if (ws !== socket) return;
      lastServerActivity = Date.now();
      try {
        const text = raw.toString("utf8");
        const parsed = JSON.parse(text) as Record<string, unknown>;
        if (parsed.type === "joined") {
          if (joinedThisSocket) return;
          joinedThisSocket = true;
          connected = true;
          updatePresence(parsed);
          reconnectAttempt = 0;
          options.onStatus?.("joined");
          if (timer) clearInterval(timer);
          timer = setInterval(() => {
            if (closed || ws !== socket) return;
            if (socket.readyState === WebSocket.OPEN && Date.now() - lastServerActivity > heartbeatTimeoutMs) {
              socket.terminate();
              return;
            }
            if (relayMobileCount > 0) void pushSnapshot(false, socket).catch(() => undefined);
          }, snapshotIntervalMs);
          timer.unref?.();
          let pushed = false;
          try {
            pushed = await pushSnapshot(true, socket);
          } catch (snapErr) {
            if (ws === socket && !initialSettled) {
              initialSettled = true;
              rejectReady(snapErr instanceof Error ? snapErr : new Error(String(snapErr)));
            }
            return;
          }
          // Let any queued TCP close/replacement run before declaring an empty room ready.
          if (relayMobileCount === 0) await new Promise<void>(resolve => setImmediate(resolve));
          if (!pushed || closed || ws !== socket || socket.readyState !== WebSocket.OPEN) return;
          if (!initialSettled) {
            initialSettled = true;
            resolveReady();
          }
          return;
        }
        if (parsed.type === "peer.status" && parsed.role === "mobile" && joinedThisSocket) {
          updatePresence(parsed);
          if (relayMobileCount === 0) return;
          // Immediately flush recent cached snapshot (<15s old) so mobile renders in <50ms instead of waiting ~600ms for AX scan,
          // then refresh asynchronously and only emit a follow-up frame if state actually changed.
          if (lastSnapshot && Date.now() - lastSnapshotCapturedAt < 15_000) {
            lastSnapshot = { ...lastSnapshot, capabilities: { ...lastSnapshot.capabilities, ...core.connectionCapabilities() } };
            lastSnapshotJson = JSON.stringify(lastSnapshot);
            lastSnapshotSentAt = Date.now();
            void sendSnapshot(lastSnapshot).catch(() => undefined);
            void pushSnapshot(false, socket).catch(() => undefined);
          } else {
            void pushSnapshot(true, socket).catch(() => undefined);
          }
          return;
        }
        if (parsed.type === "error") {
          const code = typeof parsed.code === "string" && /^[A-Z_]{1,48}$/.test(parsed.code) ? parsed.code : "UNKNOWN";
          options.onStatus?.(`relay-error:${code}`);
          if (!joinedThisSocket && !initialSettled) {
            initialSettled = true;
            rejectReady(new Error(`relay join error: ${code}`));
          }
          return;
        }
        if (!joinedThisSocket) return;
        const envelope = parsed as unknown as EncryptedEnvelope;
        const senderDeviceId = envelope.senderId;
        if (mobileIds && !mobileIds.includes(senderDeviceId)) return;
        const msg = await currentChannel.receive(envelope);
        if (closed || ws !== socket || socket.readyState !== WebSocket.OPEN) return;
        // An older relay broadcasts every response. Do not process management
        // requests until it advertises per-device routing.
        if (msg.type === "admin.request" && !mobileIds) return;
        if (autoTrustQrHolders) {
          core.trust.refresh();
          const first = !core.trust.hasRecords();
          const trusted = core.trust.trustIfNotRevoked(senderDeviceId, canEnroll());
          if (first && trusted) effectivePairingExpiry = Date.now() + DEFAULT_PAIRING_WINDOW_MS;
        }
        const reply = await core.handle(msg, senderDeviceId);
        if (reply) {
          const privateReply = reply.type === "admin.response" || reply.type === "audio.transcript";
          if (privateReply && mobileIds === undefined && relayMobileCount > 1) return;
          await currentChannel.send(reply, privateReply ? senderDeviceId : undefined);
        }
        const delay = refreshDelay(msg, reply);
        if (delay !== undefined) {
          setTimeout(() => void pushSnapshot(true, socket).catch(() => undefined), delay).unref();
        }
      } catch {
        /* silently drop malformed, replayed, or wrong-key frames; never log plaintext */
      }
    });

    socket.on("close", (code) => {
      if (ws !== socket) return;
      ws = undefined;
      connected = false;
      updatePresence({});
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      if (code === 4001) {
        closed = true;
        detach();
        options.onStatus?.("replaced");
        return;
      }
      options.onStatus?.("closed");
      if (!joinedThisSocket && !initialSettled) {
        initialSettled = true;
        rejectReady(new Error("relay closed before join"));
      }
      if (!closed) {
        scheduleReconnect();
      }
    });
  };

  connect();

  return {
    ready,
    isConnected,
    canEnroll,
    getMobileCount,
    disconnectDevice,
    isPairingLocked: () => core.isPairingLocked(),
    setPairingLocked: locked => core.setPairingLocked(locked),
    pushSnapshot: async (force = true) => {
      await pushSnapshot(force);
    },
    close: async () => {
      closed = true;
      detach();
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
        await new Promise<void>((res) => {
          ws!.once("close", () => res());
          ws!.close();
        });
      }
    },
  };
}
