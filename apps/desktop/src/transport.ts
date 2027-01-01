import {
  assertFrameWithinLimit, deriveDirectionKeys, encryptEnvelope, randomSessionNonce,
  relayJoinSchema, type EncryptedEnvelope, type HostSnapshot, type ProtocolMessage,
} from "@vpad/protocol";
import type { DesktopCore } from "./index.js";
import type { PairingCredentials } from "./pairing.js";

export type TransportCredentials = Pick<PairingCredentials, "roomId" | "roomToken" | "secretKey">;

// A new socket has its own outbound sequence. Inbound replay state lives on
// DesktopCore so that neither reconnecting nor changing transport resets it.
export function createDesktopChannel(core: DesktopCore, credentials: TransportCredentials, write: (data: string) => void) {
  const { roomId } = credentials;
  const keys = deriveDirectionKeys(credentials.secretKey, roomId);
  const sessionNonce = randomSessionNonce();
  let seq = 0;
  let outbound = Promise.resolve();
  let inbound = Promise.resolve();

  function send(message: ProtocolMessage, targetDeviceId?: string) {
    const task = outbound.then(async () => {
      const envelope = await encryptEnvelope(message, {
        roomId, senderId: core.hostId, direction: "desktop-to-mobile",
        sessionNonce, seq: ++seq, key: (await keys)["desktop-to-mobile"],
      });
      if (targetDeviceId) envelope.targetDeviceId = targetDeviceId;
      const serialized = JSON.stringify(envelope);
      assertFrameWithinLimit(serialized);
      write(serialized);
    });
    outbound = task.catch(() => undefined);
    return task;
  }

  function receive(frame: EncryptedEnvelope, deviceId?: string) {
    const task = inbound.then(async () => {
      if (frame.roomId !== roomId || frame.direction !== "mobile-to-desktop" ||
          frame.targetDeviceId !== undefined || (deviceId !== undefined && frame.senderId !== deviceId) ||
          !relayJoinSchema.shape.deviceId.safeParse(frame.senderId).success ||
          frame.senderId.trim() !== frame.senderId || typeof frame.sessionNonce !== "string" ||
          frame.sessionNonce.length > 256 || frame.sessionNonce.includes("|")) throw new Error("Invalid mobile envelope");
      return core.decryptMobile(frame, (await keys)["mobile-to-desktop"]);
    });
    // Only order decryption. Never make focus/approval wait for an ASR result.
    inbound = task.then(() => undefined, () => undefined);
    return task;
  }
  return { send, receive };
}

// One AX scan per poll, then personalize cheap per-device fields on delivery.
// Also refresh dynamic fields on the immediate cache hit following a join.
export function snapshotFor(core: DesktopCore, snapshot: HostSnapshot, deviceId: string): HostSnapshot {
  return {
    ...snapshot,
    capabilities: {
      ...snapshot.capabilities, ...core.connectionCapabilities(), callerRole: core.trust.getRole(deviceId),
    },
  };
}

export function refreshDelay(message: ProtocolMessage, reply?: ProtocolMessage): number | undefined {
  if (message.type === "task.focus") return 450;
  if (reply?.type !== "delivery.ack" || !reply.ok) return;
  if (message.type === "task.send") return 700;
  if (message.type === "task.action" && message.action !== "enter") return 450;
}
