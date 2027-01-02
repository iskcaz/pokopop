import { describe, expect, it } from "vitest";
import {
  adminRequestSchema,
  adminResponseSchema,
  trustedDeviceInfoSchema,
  deviceClientTypeSchema,
  hostHealthSchema,
  relayJoinSchema,
  agentTaskSchema,
  assertFrameWithinLimit,
  audioTranscriptSchema,
  audioTranscribeChunkSchema,
  deliveryAckSchema,
  decryptEnvelope,
  deriveDirectionKeys,
  derivePairingCode,
  encryptEnvelope,
  hostPingSchema,
  hostSnapshotSchema,
  MAX_RELAY_FRAME_BYTES,
  MAX_TEXT_CHARS,
  ReplayGuard,
  SessionReplayRegistry,
  taskActionSchema,
  taskFocusSchema,
  taskSendSchema,
  utf8ByteLength,
} from "./index.js";

describe("protocol schemas, capacity & E2EE", () => {
  it("accepts legacy tasks and round-trips bounded AX approval metadata", async () => {
    const legacy = {
      taskId: "t", agentBrand: "Codex", title: "A", sourceType: "desktop",
      status: "waiting", autoSubmitDefault: true, updatedAt: 1,
    };
    expect(agentTaskSchema.parse(legacy)).toEqual(legacy);
    for (const statusSource of ["ax_ui", "local_state", "hook", "unknown"]) {
      expect(agentTaskSchema.parse({ ...legacy, statusSource }).statusSource).toBe(statusSource);
    }
    expect(agentTaskSchema.safeParse({ ...legacy, statusSource: "other" }).success).toBe(false);
    const pendingApproval = { summary: "字".repeat(120), approveLabel: "a".repeat(40), rejectLabel: "b".repeat(40) };
    const task = { ...legacy, statusSource: "ax_ui", pendingApproval };
    for (const [field, value] of Object.entries(pendingApproval)) {
      expect(agentTaskSchema.safeParse({ ...task, pendingApproval: { [field]: value + "x" } }).success).toBe(false);
    }
    expect(agentTaskSchema.safeParse({ ...task, pendingApproval: { extra: true } }).success).toBe(false);
    expect(agentTaskSchema.parse({ ...task, pendingApproval: {} }).pendingApproval).toEqual({});
    const snapshot = hostSnapshotSchema.parse({
      type: "host.snapshot", hostId: "h", hostName: "Mac", capabilities: { localAsr: true, localAsrEngine: "sherpa-onnx/SenseVoiceSmall-int8" }, agents: [{ agentBrand: "Codex", tasks: [task] }],
    });
    expect(snapshot.capabilities?.localAsr).toBe(true);
    expect(hostSnapshotSchema.safeParse({ type: "host.snapshot", hostId: "h", hostName: "Mac", agents: [], capabilities: { other: true } }).success).toBe(false);
    const key = (await deriveDirectionKeys(new Uint8Array(32), "room"))["desktop-to-mobile"];
    const frame = await encryptEnvelope(snapshot, { roomId: "room", direction: "desktop-to-mobile", seq: 1, key });
    expect(await decryptEnvelope(frame, key)).toEqual(snapshot);
    for (const action of ["approve", "reject", "interrupt", "enter", "new_chat"]) {
      expect(taskActionSchema.parse({ type: "task.action", messageId: "m", taskId: "t", agentBrand: "Codex", action }).action).toBe(action);
    }
  });

  it("validates protocol messages, defaults autoSubmit, and aligns text cap with 64 KiB relay limit", async () => {
    expect(hostSnapshotSchema.parse({ type: "host.snapshot", hostId: "h", hostName: "Mac", agents: [] }).type).toBe(
      "host.snapshot",
    );
    expect(taskFocusSchema.parse({ type: "task.focus", taskId: "t", agentBrand: "Claude" })).toBeTruthy();
    expect(taskSendSchema.parse({ type: "task.send", messageId: "m", taskId: "t", agentBrand: "Claude", text: "hi" }).autoSubmit).toBe(false);
    expect(taskActionSchema.parse({ type: "task.action", messageId: "m", taskId: "t", agentBrand: "Claude", action: "enter" })).toBeTruthy();
    expect(deliveryAckSchema.parse({ type: "delivery.ack", messageId: "m", ok: false, reasonCode: "UNPAIRED" })).toBeTruthy();
    expect(hostPingSchema.parse({ type: "host.ping", ts: Date.now(), role: "mobile" })).toBeTruthy();
    const chunk = { type: "audio.transcribe.chunk", requestId: "r1", seq: 1, total: 2, mime: "audio/mp4", data: "YQ==" } as const;
    expect(audioTranscribeChunkSchema.parse(chunk)).toEqual(chunk);
    expect(audioTranscribeChunkSchema.safeParse({ ...chunk, seq: 2 }).success).toBe(false);
    expect(audioTranscribeChunkSchema.safeParse({ ...chunk, total: 17 }).success).toBe(false);
    expect(audioTranscribeChunkSchema.safeParse({ ...chunk, data: "a".repeat(44_001) }).success).toBe(false);
    expect(audioTranscriptSchema.parse({ type: "audio.transcript", requestId: "r1", ok: true, text: "你好", engine: "SenseVoice", durationMs: 5 }).text).toBe("你好");
    expect(audioTranscriptSchema.safeParse({ type: "audio.transcript", requestId: "r1", ok: false, reasonCode: "TOO_LARGE", detail: "d".repeat(241) }).success).toBe(false);
    expect(() => taskSendSchema.parse({ type: "task.send", messageId: "m", taskId: "t", agentBrand: "Claude", text: 1 })).toThrow();
    expect(() =>
      taskSendSchema.parse({
        type: "task.send",
        messageId: "m",
        taskId: "t",
        agentBrand: "Claude",
        text: "a".repeat(MAX_TEXT_CHARS + 1),
      }),
    ).toThrow();

    // Worst-case 3-byte Chinese text at MAX_TEXT_CHARS must fit strictly inside MAX_RELAY_FRAME_BYTES after AES-GCM + Base64
    const keys = await deriveDirectionKeys(new Uint8Array(32).fill(9), "room-cap");
    const maxChineseEnv = await encryptEnvelope(
      { type: "task.send", messageId: "m-max", taskId: "t-1", agentBrand: "Claude", text: "测".repeat(MAX_TEXT_CHARS), autoSubmit: true },
      { roomId: "room-cap", direction: "mobile-to-desktop", senderId: "m1", sessionNonce: "n1", seq: 1, key: keys["mobile-to-desktop"] },
    );
    expect(utf8ByteLength(JSON.stringify(maxChineseEnv))).toBeLessThanOrEqual(MAX_RELAY_FRAME_BYTES);

    const maxAudioChunkEnv = await encryptEnvelope(
      { ...chunk, seq: 0, total: 1, data: "A".repeat(44_000) },
      { roomId: "room-cap", direction: "mobile-to-desktop", senderId: "m1", sessionNonce: "n1", seq: 2, key: keys["mobile-to-desktop"] },
    );
    expect(utf8ByteLength(JSON.stringify(maxAudioChunkEnv))).toBeLessThanOrEqual(MAX_RELAY_FRAME_BYTES);
    expect(() => assertFrameWithinLimit(JSON.stringify(maxAudioChunkEnv), utf8ByteLength(JSON.stringify(maxAudioChunkEnv)) - 1)).toThrow(/exceeds relay limit/);
    const maxTranscriptEnv = await encryptEnvelope(
      { type: "audio.transcript", requestId: "r-max", ok: true, text: "测".repeat(MAX_TEXT_CHARS), engine: "e".repeat(64), detail: "d".repeat(240) },
      { roomId: "room-cap", direction: "desktop-to-mobile", senderId: "d1", sessionNonce: "n1", seq: 3, key: keys["desktop-to-mobile"] },
    );
    expect(utf8ByteLength(JSON.stringify(maxTranscriptEnv))).toBeLessThanOrEqual(MAX_RELAY_FRAME_BYTES);
  });

  it("encrypts by independent direction, rejects replay/tamper, and isolates multi-device & reloaded sessions", async () => {
    const key = new Uint8Array(32).fill(7);
    const keys = await deriveDirectionKeys(key, "room");
    const registry = new SessionReplayRegistry();

    const phoneA1 = await encryptEnvelope(
      { type: "host.ping", ts: 1, role: "mobile" },
      { roomId: "room", direction: "mobile-to-desktop", senderId: "phone-a", sessionNonce: "nonce-a1", seq: 1, key: keys["mobile-to-desktop"] },
    );
    const phoneB1 = await encryptEnvelope(
      { type: "host.ping", ts: 2, role: "mobile" },
      { roomId: "room", direction: "mobile-to-desktop", senderId: "phone-b", sessionNonce: "nonce-b1", seq: 1, key: keys["mobile-to-desktop"] },
    );
    // Phone A seq=1 then Phone B seq=1 must both succeed independently
    expect((await decryptEnvelope(phoneA1, keys["mobile-to-desktop"], registry)).type).toBe("host.ping");
    expect((await decryptEnvelope(phoneB1, keys["mobile-to-desktop"], registry)).type).toBe("host.ping");

    // Replaying Phone A seq=1 is rejected
    await expect(decryptEnvelope(phoneA1, keys["mobile-to-desktop"], registry)).rejects.toThrow();

    // Phone A reloads page -> new nonce-a2, seq=1 succeeds
    const phoneAReload = await encryptEnvelope(
      { type: "host.ping", ts: 3, role: "mobile" },
      { roomId: "room", direction: "mobile-to-desktop", senderId: "phone-a", sessionNonce: "nonce-a2", seq: 1, key: keys["mobile-to-desktop"] },
    );
    expect((await decryptEnvelope(phoneAReload, keys["mobile-to-desktop"], registry)).type).toBe("host.ping");

    // Replaying an envelope from retired nonce-a1 with higher seq is still rejected
    const retiredOldSession = await encryptEnvelope(
      { type: "host.ping", ts: 4, role: "mobile" },
      { roomId: "room", direction: "mobile-to-desktop", senderId: "phone-a", sessionNonce: "nonce-a1", seq: 2, key: keys["mobile-to-desktop"] },
    );
    await expect(decryptEnvelope(retiredOldSession, keys["mobile-to-desktop"], registry)).rejects.toThrow();

    // Forged high-seq packet must not poison ReplayGuard
    const singleGuard = new ReplayGuard();
    expect((await decryptEnvelope(phoneA1, keys["mobile-to-desktop"], singleGuard)).type).toBe("host.ping");
    await expect(decryptEnvelope({ ...phoneA1, seq: 9999 }, keys["mobile-to-desktop"], singleGuard)).rejects.toThrow();
    expect(singleGuard.lastSequence).toBe(1);
    await expect(decryptEnvelope(phoneA1, keys["desktop-to-mobile"])).rejects.toThrow();

    // Direction-to-message-type enforcement: request and response each travel only in their assigned direction.
    const wrongDirectionMsg = await encryptEnvelope(
      { type: "task.send", messageId: "m-bad", taskId: "t", agentBrand: "Claude", text: "hi", autoSubmit: false },
      { roomId: "room", direction: "desktop-to-mobile", senderId: "d1", sessionNonce: "nd1", seq: 1, key: keys["desktop-to-mobile"] },
    );
    await expect(decryptEnvelope(wrongDirectionMsg, keys["desktop-to-mobile"])).rejects.toThrow(/forbidden for direction/);

    const wrongAudioRequestDirection = await encryptEnvelope(
      { type: "audio.transcribe.chunk", requestId: "r", seq: 0, total: 1, mime: "audio/wav", data: "YQ==" },
      { roomId: "room", direction: "desktop-to-mobile", senderId: "d1", sessionNonce: "nd1", seq: 2, key: keys["desktop-to-mobile"] },
    );
    await expect(decryptEnvelope(wrongAudioRequestDirection, keys["desktop-to-mobile"])).rejects.toThrow(/forbidden for direction/);
    const wrongAudioResponseDirection = await encryptEnvelope(
      { type: "audio.transcript", requestId: "r", ok: false, reasonCode: "ASR_FAILED" },
      { roomId: "room", direction: "mobile-to-desktop", senderId: "m1", sessionNonce: "nm1", seq: 3, key: keys["mobile-to-desktop"] },
    );
    await expect(decryptEnvelope(wrongAudioResponseDirection, keys["mobile-to-desktop"])).rejects.toThrow(/forbidden for direction/);
  });

  it("derives stable six digit pairing code", async () => {
    expect(await derivePairingCode("r", new Uint8Array(32).fill(1))).toMatch(/^\d{6}$/);
    expect(await derivePairingCode("r", new Uint8Array(32).fill(1))).toBe(
      await derivePairingCode("r", new Uint8Array(32).fill(1)),
    );
  });
});

describe("device management protocol", () => {
  it("accepts Android app client type alongside iOS and rejects unknown types", () => {
    expect(deviceClientTypeSchema.parse("android_app")).toBe("android_app");
    expect(deviceClientTypeSchema.safeParse("android").success).toBe(false);
  });
  const device = { deviceId: "d", deviceName: "iPhone", role: "admin", clientType: "ios_app", trustedAt: 1, isCurrent: true };
  const health = {
    helperReady: true, accessibilityGranted: null, localAsrReady: false, lanDirectReady: true,
    relayConnected: false, pairingLocked: true, trustedDeviceCount: 1, onlineMobileCount: 1,
  };
  it("requires action-specific arguments, including an explicit false for unlocking", () => {
    const request = { type: "admin.request", requestId: "a", action: "set_pairing_lock" };
    expect(adminRequestSchema.safeParse(request).success).toBe(false);
    expect(adminRequestSchema.parse({ ...request, locked: false }).locked).toBe(false);
    expect(adminRequestSchema.safeParse({ ...request, action: "revoke_device" }).success).toBe(false);
    expect(adminRequestSchema.safeParse({ ...request, action: "list_devices", role: "admin" }).success).toBe(false);
    expect(relayJoinSchema.parse({ type: "join", role: "mobile", roomId: "r", roomToken: "t", deviceId: " d ", admin: true }))
      .toEqual({ type: "join", role: "mobile", roomId: "r", roomToken: "t", deviceId: "d" });
  });
  it("accepts bounded tokens only on requests, never on replies or device records", () => {
    const request = { type: "admin.request", requestId: "test", action: "host_health" };
    const reply = { ...request, type: "admin.response", ok: true, canManageDevices: false };
    expect(adminResponseSchema.parse(reply).canManageDevices).toBe(false);
    for (const length of [15, 16, 43, 128, 129]) {
      const adminToken = "a".repeat(length);
      expect(adminRequestSchema.safeParse({ ...request, adminToken }).success).toBe(length >= 16 && length <= 128);
      expect(adminResponseSchema.safeParse({ ...reply, adminToken }).success).toBe(false);
      expect(trustedDeviceInfoSchema.safeParse({ ...device, adminToken }).success).toBe(false);
    }
    expect(trustedDeviceInfoSchema.safeParse({ ...device, adminTokenHash: "a".repeat(64) }).success).toBe(false);
  });
  it("strictly bounds device and diagnostic metadata", () => {
    for (const extra of [{ deviceId: "x".repeat(129) }, { deviceName: "x".repeat(65) }, { role: "owner" },
      { trustedAt: Infinity }, { secretKey: "bad" }]) {
      expect(trustedDeviceInfoSchema.safeParse({ ...device, ...extra }).success).toBe(false);
    }
    for (const extra of [{ onlineMobileCount: -1 }, { trustedDeviceCount: 1.5 }, { other: true }]) {
      expect(hostHealthSchema.safeParse({ ...health, ...extra }).success).toBe(false);
    }
    const capabilities = { helperReady: true, accessibilityGranted: null, transport: "lan", callerRole: "admin",
      pairingLocked: false, trustedDeviceCount: 2, onlineMobileCount: 1, lanDirect: true };
    expect(hostSnapshotSchema.parse({ type: "host.snapshot", hostId: "a", hostName: "a", agents: [], capabilities }).capabilities)
      .toEqual(capabilities);
  });
  it("round-trips encrypted requests and responses only in the expected direction", async () => {
    const keys = await deriveDirectionKeys(new Uint8Array(32), "room");
    const request = adminRequestSchema.parse({
      type: "admin.request", requestId: "1", action: "revoke_device", targetDeviceId: "m", adminToken: "a".repeat(43),
    });
    const response = adminResponseSchema.parse({
      type: "admin.response", requestId: "1", action: "revoke_device", ok: true, reasonCode: "OK", devices: [device], health,
    });
    for (const message of [request, response]) {
      for (const direction of ["mobile-to-desktop", "desktop-to-mobile"] as const) {
        const key = keys[direction];
        const frame = await encryptEnvelope(message, { roomId: "room", direction, key, seq: 1 });
        const decoded = decryptEnvelope(JSON.parse(JSON.stringify(frame)), key);
        if ((message === request) === (direction === "mobile-to-desktop")) await expect(decoded).resolves.toEqual(message);
        else await expect(decoded).rejects.toThrow(/forbidden/);
      }
    }
  });
});
