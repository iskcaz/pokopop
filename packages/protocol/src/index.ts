import { z } from "zod";

export const PROTOCOL_VERSION = "1.0.0-draft" as const;
export const MAX_RELAY_FRAME_BYTES = 64 * 1024;
/** Safe upper bound for text field so JSON + AES-GCM + Base64 + envelope stays strictly under 64 KiB even for 3-byte UTF-8 Chinese text. */
export const MAX_TEXT_CHARS = 14_000;
export const TASK_STATUSES = ["idle", "busy", "waiting"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const statusSourceSchema = z.enum(["ax_ui", "local_state", "hook", "unknown"]);
export type StatusSource = z.infer<typeof statusSourceSchema>;
export const pendingApprovalSchema = z.object({
  summary: z.string().max(120).optional(),
  approveLabel: z.string().max(40).optional(),
  rejectLabel: z.string().max(40).optional(),
}).strict();
export type PendingApproval = z.infer<typeof pendingApprovalSchema>;
export const TASK_SOURCES = ["cli", "browser", "desktop"] as const;
export type TaskSource = (typeof TASK_SOURCES)[number];

export const agentTaskSchema = z.object({
  taskId: z.string().min(1),
  agentBrand: z.string().min(1),
  title: z.string().min(1),
  sourceType: z.enum(TASK_SOURCES),
  status: z.enum(TASK_STATUSES),
  statusSource: statusSourceSchema.optional(),
  activitySummary: z.string().max(80).optional(),
  pendingApproval: pendingApprovalSchema.optional(),
  cwd: z.string().optional(),
  windowTitle: z.string().optional(),
  bundleId: z.string().optional(),
  autoSubmitDefault: z.boolean().default(true),
  updatedAt: z.number().finite(),
}).strict();

export type AgentTask = z.infer<typeof agentTaskSchema>;

export const deviceRoleSchema = z.enum(["admin", "member"]);
export type DeviceRole = z.infer<typeof deviceRoleSchema>;
export const deviceClientTypeSchema = z.enum(["ios_app", "android_app", "web", "unknown"]);
export type DeviceClientType = z.infer<typeof deviceClientTypeSchema>;
const deviceIdSchema = z.string().min(1).max(128);
const countSchema = z.number().int().min(0);
export const trustedDeviceInfoSchema = z.object({
  deviceId: deviceIdSchema,
  deviceName: z.string().max(64).optional(),
  role: deviceRoleSchema,
  clientType: deviceClientTypeSchema,
  trustedAt: z.number().finite(),
  lastSeenAt: z.number().finite().optional(),
  revokedAt: z.number().finite().optional(),
  isCurrent: z.boolean().optional(),
}).strict();
export type TrustedDeviceInfo = z.infer<typeof trustedDeviceInfoSchema>;
export const hostHealthSchema = z.object({
  helperReady: z.boolean(),
  accessibilityGranted: z.boolean().nullable(),
  localAsrReady: z.boolean(),
  localAsrEngine: z.string().max(64).optional(),
  lanDirectReady: z.boolean(),
  relayConnected: z.boolean(),
  pairingLocked: z.boolean(),
  trustedDeviceCount: countSchema,
  onlineMobileCount: countSchema,
}).strict();
export type HostHealth = z.infer<typeof hostHealthSchema>;

const adminFields = {
  requestId: z.string().min(1).max(64),
  action: z.enum(["list_devices", "revoke_device", "set_pairing_lock", "host_health"]),
};
export const adminRequestSchema = z.object({
  type: z.literal("admin.request"),
  ...adminFields,
  adminToken: z.string().min(16).max(128).optional(),
  targetDeviceId: deviceIdSchema.optional(),
  locked: z.boolean().optional(),
}).strict().superRefine((request, context) => {
  if (request.action === "revoke_device" && !request.targetDeviceId) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["targetDeviceId"], message: "targetDeviceId required" });
  }
  if (request.action === "set_pairing_lock" && request.locked === undefined) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ["locked"], message: "locked required" });
  }
});
export type AdminRequest = z.infer<typeof adminRequestSchema>;
export const adminResponseSchema = z.object({
  type: z.literal("admin.response"),
  ...adminFields,
  ok: z.boolean(),
  reasonCode: z.enum(["OK", "UNPAIRED", "FORBIDDEN", "INVALID_TARGET", "CANNOT_REVOKE_SELF"]).optional(),
  devices: z.array(trustedDeviceInfoSchema).optional(),
  // A role alone cannot distinguish CLI grants from an ID with a missing token.
  canManageDevices: z.boolean().optional(),
  pairingLocked: z.boolean().optional(),
  health: hostHealthSchema.optional(),
}).strict();
export type AdminResponse = z.infer<typeof adminResponseSchema>;

// These are transport control frames, never accepted as encrypted application messages.
export const relayJoinSchema = z.object({
  type: z.literal("join"),
  roomId: z.string().min(1).max(256),
  roomToken: z.string().min(1).max(256),
  role: z.enum(["desktop", "mobile"]),
  includeMobileIds: z.boolean().optional(),
  deviceId: z.string().trim().min(1).max(128).regex(/^[^|\x00-\x1f\x7f]+$/),
});
export const relayDisconnectSchema = z.object({
  type: z.literal("peer.disconnect"),
  deviceId: deviceIdSchema,
}).strict();

export const hostSnapshotSchema = z.object({
  type: z.literal("host.snapshot"),
  hostId: z.string().min(1),
  hostName: z.string().min(1),
  capabilities: z.object({
    localAsr: z.boolean().optional(),
    localAsrEngine: z.string().max(64).optional(),
    lanDirect: z.boolean().optional(),
    helperReady: z.boolean().optional(),
    accessibilityGranted: z.boolean().nullable().optional(),
    pairingLocked: z.boolean().optional(),
    trustedDeviceCount: countSchema.optional(),
    onlineMobileCount: countSchema.optional(),
    transport: z.enum(["lan", "relay"]).optional(),
    callerRole: deviceRoleSchema.optional(),
  }).strict().optional(),
  agents: z.array(z.object({
    agentBrand: z.string().min(1),
    tasks: z.array(agentTaskSchema),
  }).strict()),
}).strict();
export type HostSnapshot = z.infer<typeof hostSnapshotSchema>;

export const taskFocusSchema = z.object({
  type: z.literal("task.focus"),
  taskId: z.string().min(1),
  agentBrand: z.string().min(1),
}).strict();
export type TaskFocus = z.infer<typeof taskFocusSchema>;

export const taskSendSchema = z.object({
  type: z.literal("task.send"),
  messageId: z.string().min(1),
  taskId: z.string().min(1),
  agentBrand: z.string().min(1),
  text: z.string().max(MAX_TEXT_CHARS),
  autoSubmit: z.boolean().default(false),
}).strict();
export type TaskSend = z.infer<typeof taskSendSchema>;

export const taskActionSchema = z.object({
  type: z.literal("task.action"),
  messageId: z.string().min(1),
  taskId: z.string().min(1),
  agentBrand: z.string().min(1),
  action: z.enum(["interrupt", "enter", "approve", "reject", "new_chat"]),
}).strict();
export type TaskAction = z.infer<typeof taskActionSchema>;

export const deliveryAckSchema = z.object({
  type: z.literal("delivery.ack"),
  messageId: z.string().min(1),
  ok: z.boolean(),
  reasonCode: z.enum([
    "OK",
    "NOT_WHITELISTED",
    "NOT_EDITABLE_FOCUS",
    "SECURE_INPUT_ACTIVE",
    "TARGET_NOT_FOUND",
    "INJECT_FAILED",
    "UNPAIRED",
  ]).optional(),
  detail: z.string().max(2000).optional(),
}).strict();
export type DeliveryAck = z.infer<typeof deliveryAckSchema>;

export const hostPingSchema = z.object({
  type: z.literal("host.ping"),
  ts: z.number().finite(),
  role: z.enum(["desktop", "mobile"]),
  pong: z.boolean().optional(),
}).strict();
export type HostPing = z.infer<typeof hostPingSchema>;

export const audioTranscribeChunkSchema = z.object({
  type: z.literal("audio.transcribe.chunk"),
  requestId: z.string().min(1).max(64),
  seq: z.number().int().min(0).max(15),
  total: z.number().int().min(1).max(16),
  mime: z.enum(["audio/mp4", "audio/aac", "audio/wav", "audio/webm"]),
  data: z.string().min(1).max(44_000),
}).strict().superRefine((chunk, context) => {
  if (chunk.seq >= chunk.total) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["seq"],
      message: "seq must be less than total",
    });
  }
});
export type AudioTranscribeChunk = z.infer<typeof audioTranscribeChunkSchema>;

export const audioTranscriptSchema = z.object({
  type: z.literal("audio.transcript"),
  requestId: z.string().min(1).max(64),
  ok: z.boolean(),
  text: z.string().max(MAX_TEXT_CHARS).optional(),
  engine: z.string().max(64).optional(),
  durationMs: z.number().finite().min(0).optional(),
  reasonCode: z.enum(["UNPAIRED", "ASR_UNAVAILABLE", "AUDIO_INVALID", "ASR_FAILED", "RATE_LIMITED", "TOO_LARGE"]).optional(),
  detail: z.string().max(240).optional(),
}).strict();
export type AudioTranscript = z.infer<typeof audioTranscriptSchema>;

// audioTranscribeChunkSchema has a cross-field seq/total refinement, so use a
// regular union here because Zod's discriminatedUnion accepts only plain objects.
export const messageSchema = z.union([
  hostSnapshotSchema,
  taskFocusSchema,
  taskSendSchema,
  taskActionSchema,
  deliveryAckSchema,
  hostPingSchema,
  audioTranscribeChunkSchema,
  audioTranscriptSchema,
  adminRequestSchema,
  adminResponseSchema,
]);
export type ProtocolMessage = z.infer<typeof messageSchema>;
export const protocolSchemas = {
  deviceRoleSchema,
  deviceClientTypeSchema,
  trustedDeviceInfoSchema,
  hostHealthSchema,
  adminRequestSchema,
  adminResponseSchema,
  relayJoinSchema,
  relayDisconnectSchema,
  hostSnapshotSchema,
  taskFocusSchema,
  taskSendSchema,
  taskActionSchema,
  deliveryAckSchema,
  hostPingSchema,
  audioTranscribeChunkSchema,
  audioTranscriptSchema,
  messageSchema,
};

export type Direction = "desktop-to-mobile" | "mobile-to-desktop";
export const directions = ["desktop-to-mobile", "mobile-to-desktop"] as const;

export interface EncryptedEnvelope {
  /** Optional desktop-to-mobile routing hint. Never used as proof of identity. */
  targetDeviceId?: string;
  version: typeof PROTOCOL_VERSION;
  roomId: string;
  direction: Direction;
  senderId: string;
  sessionNonce: string;
  seq: number;
  iv: string;
  ciphertext: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function cryptoApi(): Crypto {
  const value = globalThis.crypto;
  if (!value?.subtle) throw new Error("Web Crypto API unavailable");
  return value;
}

function bytes(value: Uint8Array | ArrayBuffer | string): Uint8Array {
  if (typeof value !== "string") return value instanceof Uint8Array ? value : new Uint8Array(value);
  return fromBase64(value);
}

export function toBase64(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function fromBase64(value: string): Uint8Array {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  cryptoApi().getRandomValues(out);
  return out;
}

export function randomSecretKey(): Uint8Array {
  return randomBytes(32);
}

export function randomSessionNonce(): string {
  return toBase64(randomBytes(12));
}

function source(value: Uint8Array): BufferSource {
  return value as unknown as BufferSource;
}

async function digest(value: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await cryptoApi().subtle.digest("SHA-256", source(value)));
}

export async function deriveDirectionKeys(
  sharedKey: Uint8Array | string,
  roomId = "",
): Promise<Record<Direction, CryptoKey>> {
  const raw = bytes(sharedKey);
  if (raw.byteLength !== 32) throw new Error("shared key must be 32 bytes");
  const base = await cryptoApi().subtle.importKey("raw", source(raw), "HKDF", false, ["deriveKey"]);
  const result = {} as Record<Direction, CryptoKey>;
  for (const direction of directions) {
    result[direction] = await cryptoApi().subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: source(textEncoder.encode(roomId)),
        info: source(textEncoder.encode(`vpad/${direction}`)),
      },
      base,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  }
  return result;
}

export async function deriveRoomToken(roomId: string, sharedKey: Uint8Array | string): Promise<string> {
  const key = bytes(sharedKey);
  return toBase64(await digest(new Uint8Array([...textEncoder.encode(`vpad-room-token:${roomId}:`), ...key])));
}

export async function derivePairingCode(roomId: string, sharedKey: Uint8Array | string): Promise<string> {
  const hash = await digest(new Uint8Array([...textEncoder.encode(`vpad-pair:${roomId}:`), ...bytes(sharedKey)]));
  const number = new DataView(hash.buffer, hash.byteOffset, 4).getUint32(0) % 1_000_000;
  return number.toString().padStart(6, "0");
}

export const pairingShortCode = derivePairingCode;

function aadFor(roomId: string, direction: Direction, senderId: string, sessionNonce: string, seq: number): Uint8Array {
  return textEncoder.encode(`${roomId}|${direction}|${senderId}|${sessionNonce}|${seq}`);
}

export function utf8ByteLength(value: string): number {
  return textEncoder.encode(value).byteLength;
}

export function assertFrameWithinLimit(serializedFrame: string, maxBytes = MAX_RELAY_FRAME_BYTES): void {
  const size = utf8ByteLength(serializedFrame);
  if (size > maxBytes) {
    throw new Error(`frame size ${size} exceeds relay limit ${maxBytes}`);
  }
}

export async function encryptEnvelope(
  message: ProtocolMessage,
  params: {
    roomId: string;
    direction: Direction;
    seq: number;
    key: CryptoKey;
    senderId?: string;
    sessionNonce?: string;
    maxFrameBytes?: number;
  },
): Promise<EncryptedEnvelope> {
  messageSchema.parse(message);
  if (!Number.isSafeInteger(params.seq) || params.seq < 0) throw new Error("invalid sequence");
  const senderId = params.senderId ?? "default";
  const sessionNonce = params.sessionNonce ?? "default";
  if (!senderId || !sessionNonce) throw new Error("senderId and sessionNonce required");

  const iv = randomBytes(12);
  const plaintext = textEncoder.encode(JSON.stringify(message));
  const encrypted = new Uint8Array(
    await cryptoApi().subtle.encrypt(
      {
        name: "AES-GCM",
        iv: source(iv),
        additionalData: source(aadFor(params.roomId, params.direction, senderId, sessionNonce, params.seq)),
      },
      params.key,
      source(plaintext),
    ),
  );
  const envelope: EncryptedEnvelope = {
    version: PROTOCOL_VERSION,
    roomId: params.roomId,
    direction: params.direction,
    senderId,
    sessionNonce,
    seq: params.seq,
    iv: toBase64(iv),
    ciphertext: toBase64(encrypted),
  };
  assertFrameWithinLimit(JSON.stringify(envelope), params.maxFrameBytes ?? MAX_RELAY_FRAME_BYTES);
  return envelope;
}

const ALLOWED_TYPES_BY_DIRECTION: Record<Direction, ReadonlySet<ProtocolMessage["type"]>> = {
  "mobile-to-desktop": new Set(["task.focus", "task.send", "task.action", "host.ping", "audio.transcribe.chunk", "admin.request"]),
  "desktop-to-mobile": new Set(["host.snapshot", "delivery.ack", "host.ping", "audio.transcript", "admin.response"]),
};

export async function decryptEnvelope<T extends ProtocolMessage = ProtocolMessage>(
  envelope: EncryptedEnvelope,
  key: CryptoKey,
  guard?: ReplayGuard | SessionReplayRegistry,
): Promise<T> {
  if (envelope.version !== PROTOCOL_VERSION) throw new Error("unsupported envelope version");
  if (!directions.includes(envelope.direction)) throw new Error("invalid direction");
  if (!envelope.senderId || !envelope.sessionNonce) throw new Error("missing sender identity");

  // Check replay without mutating state before AES-GCM authentication succeeds.
  if (guard instanceof SessionReplayRegistry) {
    guard.check(envelope.senderId, envelope.sessionNonce, envelope.seq);
  } else {
    guard?.check(envelope.seq);
  }

  const plaintext = new Uint8Array(
    await cryptoApi().subtle.decrypt(
      {
        name: "AES-GCM",
        iv: source(fromBase64(envelope.iv)),
        additionalData: source(
          aadFor(envelope.roomId, envelope.direction, envelope.senderId, envelope.sessionNonce, envelope.seq),
        ),
      },
      key,
      source(fromBase64(envelope.ciphertext)),
    ),
  );
  const parsed = messageSchema.parse(JSON.parse(textDecoder.decode(plaintext))) as T;
  if (!ALLOWED_TYPES_BY_DIRECTION[envelope.direction].has(parsed.type)) {
    throw new Error(`message type ${parsed.type} forbidden for direction ${envelope.direction}`);
  }

  if (guard instanceof SessionReplayRegistry) {
    guard.commit(envelope.senderId, envelope.sessionNonce, envelope.seq);
  } else {
    guard?.commit(envelope.seq);
  }
  return parsed;
}

export class ReplayGuard {
  private highest = -1;
  get lastSequence(): number {
    return this.highest;
  }
  check(seq: number): void {
    if (!Number.isSafeInteger(seq) || seq <= this.highest) {
      throw new Error("replay or out-of-order envelope");
    }
  }
  commit(seq: number): void {
    this.check(seq);
    this.highest = seq;
  }
  accept(seq: number): void {
    this.commit(seq);
  }
  reset(): void {
    this.highest = -1;
  }
}

/**
 * Tracks independent ReplayGuard state per (senderId, sessionNonce) so multiple phones
 * or a phone page reload (new random sessionNonce) do not collide, while replaying any
 * previously retired sessionNonce or old seq within an active session is rejected.
 */
export class SessionReplayRegistry {
  private readonly active = new Map<string, { sessionNonce: string; guard: ReplayGuard }>();
  private readonly retiredNonces = new Map<string, Set<string>>();

  constructor(private readonly maxRetiredPerSender = 32) {}

  check(senderId: string, sessionNonce: string, seq: number): void {
    if (!Number.isSafeInteger(seq) || seq < 0) throw new Error("invalid sequence");
    const retired = this.retiredNonces.get(senderId);
    if (retired?.has(sessionNonce)) {
      throw new Error("replayed retired session nonce");
    }
    const entry = this.active.get(senderId);
    if (entry && entry.sessionNonce === sessionNonce) {
      entry.guard.check(seq);
    }
  }

  commit(senderId: string, sessionNonce: string, seq: number): void {
    this.check(senderId, sessionNonce, seq);
    const existing = this.active.get(senderId);
    if (existing && existing.sessionNonce === sessionNonce) {
      existing.guard.commit(seq);
      return;
    }
    if (existing) {
      let retired = this.retiredNonces.get(senderId);
      if (!retired) {
        retired = new Set<string>();
        this.retiredNonces.set(senderId, retired);
      }
      retired.add(existing.sessionNonce);
      if (retired.size > this.maxRetiredPerSender) {
        const oldest = retired.values().next().value;
        if (oldest !== undefined) retired.delete(oldest);
      }
    }
    const guard = new ReplayGuard();
    guard.commit(seq);
    this.active.set(senderId, { sessionNonce, guard });
  }
}

export async function createEnvelopeCrypto(sharedKey: Uint8Array | string, roomId: string) {
  return deriveDirectionKeys(sharedKey, roomId);
}
