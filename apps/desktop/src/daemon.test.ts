import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { createServer } from "node:http";
import {
  decryptEnvelope,
  deriveDirectionKeys,
  encryptEnvelope,
  MAX_RELAY_FRAME_BYTES,
  randomSessionNonce,
  SessionReplayRegistry,
  type EncryptedEnvelope,
  type HostSnapshot,
  type TaskAction,
  type TaskSend,
} from "@vpad/protocol";
import { createRelayServer } from "@vpad/relay";
import type { TranscriptStep } from "./antigravity.js";
import { createPairing, DesktopCore, DeviceTrustStore, MockDesktopInjector, startDesktopDaemon } from "./index.js";

// Mock windows must never read the developer’s real CLI or Antigravity sessions.
const isolatedState = { homeDir: import.meta.dirname };

const canBind = await new Promise<boolean>((resolve) => {
  const probe = createServer();
  probe.once("error", () => resolve(false));
  probe.listen(0, "127.0.0.1", () => probe.close(() => resolve(true)));
});

describe("desktop daemon encrypted loop, per-device revoke, serialization & exact window", () => {
  it.skipIf(!canBind)("supports two phones independently, revokes only one deviceId, preserves exact windowTitle, and serializes concurrent sends", async () => {
    const relay = createRelayServer({ port: 0, rateLimitPerSecond: 40 });
    await new Promise((r) => relay.server.once("listening", r));
    const relayUrl = relay.address()!;

    const injector = new MockDesktopInjector();
    injector.delayMs = 25;
    injector.windows = [
      { appName: "Antigravity", bundleId: "com.google.antigravity", windowTitles: ["Window Alpha", "Window Beta"] },
    ];
    const core = new DesktopCore({ injector, desktopState: isolatedState });
    const pairing = await createPairing("http://127.0.0.1:5173/", relayUrl);

    const daemon = startDesktopDaemon({
      core,
      pairing,
      relayUrl,
      snapshotIntervalMs: 60_000,
    });
    await daemon.ready;

    const keys = await deriveDirectionKeys(pairing.secretKey, pairing.roomId);
    const connectMobile = async (deviceId: string) => {
      const ws = new WebSocket(relayUrl);
      await new Promise<void>((res, rej) => {
        ws.once("open", () => res());
        ws.once("error", rej);
      });
      const queue: string[] = [];
      const waiters: Array<(msg: string) => void> = [];
      ws.on("message", (d) => {
        const s = d.toString("utf8");
        const w = waiters.shift();
        if (w) w(s);
        else queue.push(s);
      });
      const next = () =>
        queue.length > 0 ? Promise.resolve(queue.shift()!) : new Promise<string>((res) => waiters.push(res));
      ws.send(JSON.stringify({ type: "join", roomId: pairing.roomId, roomToken: pairing.roomToken, role: "mobile", deviceId }));
      expect(JSON.parse(await next()).type).toBe("joined");
      return { ws, next, deviceId, nonce: randomSessionNonce(), seq: 0, replay: new SessionReplayRegistry() };
    };

    const m1 = await connectMobile("phone-1");
    const m2 = await connectMobile("phone-2");

    // Joining mobile must trigger an immediate snapshot push from desktop without manual pushSnapshot()!
    const snap1 = await decryptEnvelope(JSON.parse(await m1.next()) as EncryptedEnvelope, keys["desktop-to-mobile"], m1.replay);
    // Drain m2's auto-pushed snapshot (plus the extra snapshot pushed when m2 joined)
    await m2.next();
    await m1.next(); // consume snapshot pushed when m2 joined
    expect(snap1.type).toBe("host.snapshot");
    if (snap1.type !== "host.snapshot") throw new Error("unexpected");
    const betaTask = snap1.agents[0]!.tasks.find((t) => t.title === "Window Beta")!;
    expect(betaTask).toBeTruthy();

    // Concurrent sends from phone-1 and phone-2 (both starting at seq=1) must BOTH succeed and serialize injector calls
    const send1 = await encryptEnvelope(
      { type: "task.send", messageId: "m1-a", taskId: betaTask.taskId, agentBrand: "Antigravity", text: "from phone 1", autoSubmit: true },
      { roomId: pairing.roomId, direction: "mobile-to-desktop", senderId: m1.deviceId, sessionNonce: m1.nonce, seq: ++m1.seq, key: keys["mobile-to-desktop"] },
    );
    const send2 = await encryptEnvelope(
      { type: "task.send", messageId: "m2-a", taskId: betaTask.taskId, agentBrand: "Antigravity", text: "from phone 2", autoSubmit: true },
      { roomId: pairing.roomId, direction: "mobile-to-desktop", senderId: m2.deviceId, sessionNonce: m2.nonce, seq: ++m2.seq, key: keys["mobile-to-desktop"] },
    );
    m1.ws.send(JSON.stringify(send1));
    m2.ws.send(JSON.stringify(send2));

    // Read 2 ACKs (both phones receive desktop broadcasts in room)
    const ackA = await decryptEnvelope(JSON.parse(await m1.next()) as EncryptedEnvelope, keys["desktop-to-mobile"], m1.replay);
    const ackB = await decryptEnvelope(JSON.parse(await m1.next()) as EncryptedEnvelope, keys["desktop-to-mobile"], m1.replay);
    expect([ackA.type, ackB.type]).toEqual(["delivery.ack", "delivery.ack"]);
    if (ackA.type === "delivery.ack" && ackB.type === "delivery.ack") {
      expect(ackA.ok).toBe(true);
      expect(ackB.ok).toBe(true);
    }
    expect(injector.maxObservedConcurrency).toBe(1);
    expect(injector.last?.windowTitle).toBe("Window Beta");

    expect(daemon.canEnroll()).toBe(true);
    const expired = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60_000);
    try { expect(daemon.canEnroll()).toBe(false); }
    finally { expired.mockRestore(); }

    // Revoke ONLY phone-1; phone-1 must get UNPAIRED while phone-2 continues to work!
    core.trust.revoke("phone-1");
    const send1Revoked = await encryptEnvelope(
      { type: "task.send", messageId: "m1-revoked", taskId: betaTask.taskId, agentBrand: "Antigravity", text: "blocked", autoSubmit: true },
      { roomId: pairing.roomId, direction: "mobile-to-desktop", senderId: m1.deviceId, sessionNonce: m1.nonce, seq: ++m1.seq, key: keys["mobile-to-desktop"] },
    );
    m1.ws.send(JSON.stringify(send1Revoked));
    const ackRevoked = await decryptEnvelope(JSON.parse(await m1.next()) as EncryptedEnvelope, keys["desktop-to-mobile"], m1.replay);
    expect(ackRevoked.type).toBe("delivery.ack");
    if (ackRevoked.type === "delivery.ack") {
      expect(ackRevoked.ok).toBe(false);
      expect(ackRevoked.reasonCode).toBe("UNPAIRED");
    }

    const send2StillOk = await encryptEnvelope(
      { type: "task.send", messageId: "m2-ok", taskId: betaTask.taskId, agentBrand: "Antigravity", text: "still works", autoSubmit: true },
      { roomId: pairing.roomId, direction: "mobile-to-desktop", senderId: m2.deviceId, sessionNonce: m2.nonce, seq: ++m2.seq, key: keys["mobile-to-desktop"] },
    );
    m2.ws.send(JSON.stringify(send2StillOk));
    const ackStillOk = await decryptEnvelope(JSON.parse(await m1.next()) as EncryptedEnvelope, keys["desktop-to-mobile"], m1.replay);
    expect(ackStillOk.type).toBe("delivery.ack");
    if (ackStillOk.type === "delivery.ack") {
      expect(ackStillOk.ok).toBe(true);
      expect(ackStillOk.messageId).toBe("m2-ok");
    }

    m1.ws.close();
    m2.ws.close();
    await daemon.close();
    await relay.close();
  });

  it("enforces fail-closed unknown taskId, desktop autoSubmit upper bound, messageId idempotency, and persistent trust revocation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vpad-trust-"));
    const trustPath = join(dir, "trust.json");
    const injector = new MockDesktopInjector();
    injector.windows = [
      { appName: "终端", bundleId: "com.apple.Terminal", windowTitles: ["zsh - project"] },
      { appName: "Windows Terminal", bundleId: "win:windowsterminal.exe", pid: 4242, windowTitles: ["PowerShell"] },
      { appName: "Antigravity", bundleId: "com.google.antigravity", windowTitles: ["vpad", "超".repeat(10_000)] },
      { appName: "Google Chrome", bundleId: "com.google.Chrome", windowTitles: ["Random Webpage"] },
    ];
    const core = new DesktopCore({ injector, desktopState: isolatedState, trustStorePath: trustPath });
    core.trust.trust("phone-a");
    core.trust.revoke("phone-bad");

    // Persistence across restarts: new store loads trust & revocation cleanly
    const reloaded = new DeviceTrustStore(trustPath);
    expect(reloaded.isTrusted("phone-a")).toBe(true);
    expect(reloaded.isRevoked("phone-bad")).toBe(true);
    expect(reloaded.trustIfNotRevoked("phone-bad")).toBe(false);

    const snap = await core.snapshot();
    // 0. Generic browsers are excluded by default; giant 10,000-char titles are clipped to stay strictly inside 64 KiB cap
    expect(snap.agents.some((a) => a.agentBrand === "Google Chrome")).toBe(false);
    const agTasks = snap.agents.find((a) => a.agentBrand === "Antigravity")!.tasks;
    expect(agTasks.every((t) => t.title.length <= 165)).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(snap), "utf8")).toBeLessThan(8192);
    // 1. Unknown taskId (e.g. demo or stale) MUST fail closed with TARGET_NOT_FOUND
    const unknownAck = await core.handle(
      { type: "task.send", messageId: "u-1", taskId: "claude-demo", agentBrand: "Claude", text: "nope", autoSubmit: true },
      "phone-a",
    );
    expect(unknownAck?.type === "delivery.ack" && !unknownAck.ok && unknownAck.reasonCode === "TARGET_NOT_FOUND").toBe(true);
    expect(injector.last).toBeUndefined();

    // 2. Desktop policy acts as upper bound: Terminal defaults to insert-only even if phone passes autoSubmit:true
    const termTask = snap.agents.find((a) => a.agentBrand === "终端")!.tasks[0]!;
    const termAck = await core.handle(
      { type: "task.send", messageId: "t-1", taskId: termTask.taskId, agentBrand: "终端", text: "ls -la", autoSubmit: true },
      "phone-a",
    );
    expect(termAck?.type === "delivery.ack" && termAck.ok).toBe(true);
    expect(injector.last?.autoSubmit).toBe(false);
    expect(injector.last?.bundleId).toBe("com.apple.Terminal");

    // Windows terminals are in the host allow-list but remain insert-only by default.
    const windowsTerminal = snap.agents.find((a) => a.agentBrand === "Windows Terminal")!.tasks[0]!;
    const windowsAck = await core.handle(
      { type: "task.send", messageId: "win-terminal-1", taskId: windowsTerminal.taskId, agentBrand: windowsTerminal.agentBrand, text: "Get-ChildItem", autoSubmit: true },
      "phone-a",
    );
    expect(windowsAck?.type === "delivery.ack" && windowsAck.ok).toBe(true);
    expect(injector.last).toMatchObject({ autoSubmit: false, pid: 4242, bundleId: "win:windowsterminal.exe" });

    // 3. Duplicate messageId returns cached ACK without re-injecting
    delete injector.last;
    const dupAck = await core.handle(
      { type: "task.send", messageId: "t-1", taskId: termTask.taskId, agentBrand: "终端", text: "ls -la", autoSubmit: true },
      "phone-a",
    );
    expect(dupAck).toEqual(termAck);
    expect(injector.last).toBeUndefined();
  });

  it.skipIf(!canBind)("automatically reconnects after relay drops the desktop socket without exiting", async () => {
    const relay = createRelayServer({ port: 0, rateLimitPerSecond: 20 });
    await new Promise((r) => relay.server.once("listening", r));
    const relayUrl = relay.address()!;

    const injector = new MockDesktopInjector();
    injector.windows = [{ appName: "Antigravity", bundleId: "com.google.antigravity", windowTitles: ["vpad"] }];
    const core = new DesktopCore({ injector, desktopState: isolatedState });
    const pairing = await createPairing("http://127.0.0.1:5173/", relayUrl);

    let joins = 0;
    let resolveRejoined!: () => void;
    const rejoined = new Promise<void>((res) => {
      resolveRejoined = res;
    });

    const daemon = startDesktopDaemon({
      core,
      pairing,
      relayUrl,
      reconnectBaseMs: 40,
      reconnectMaxMs: 200,
      snapshotIntervalMs: 60_000,
      onStatus: (ev) => {
        if (ev === "joined") {
          joins += 1;
          if (joins === 2) resolveRejoined();
        }
      },
    });
    await daemon.ready;
    expect(joins).toBe(1);

    // Force-drop the desktop connection on the relay side (simulating sleep / network blip)
    const room = relay.rooms.get(pairing.roomId)!;
    for (const entry of [...room.clients]) {
      entry.ws.terminate();
    }

    await rejoined;
    expect(joins).toBe(2);

    await daemon.close();
    await relay.close();
  });

  it("exposes per-session tasks from multi-session AI apps and routes exact sessionTitle", async () => {
    const injector = new MockDesktopInjector();
    injector.windows = [
      {
        appName: "ChatGPT",
        bundleId: "com.openai.codex",
        windowTitles: ["ChatGPT"],
        sessions: ["修复窗口切换逻辑", "补充接口集成测试"],
      },
    ];
    const core = new DesktopCore({ injector, desktopState: isolatedState });
    core.trust.trust("iphone-1");
    const snap = await core.snapshot();
    const gpt = snap.agents.find((a) => a.agentBrand === "ChatGPT")!;
    expect(gpt.tasks.map((t) => t.title)).toEqual(["修复窗口切换逻辑", "补充接口集成测试"]);

    const second = gpt.tasks[1]!;
    const ack = await core.handle(
      { type: "task.send", messageId: "sess-1", taskId: second.taskId, agentBrand: "ChatGPT", text: "你好", autoSubmit: true },
      "iphone-1",
    );
    expect(ack?.type === "delivery.ack" && ack.ok).toBe(true);
    expect(injector.last?.sessionTitle).toBe("补充接口集成测试");
    expect(injector.last?.bundleId).toBe("com.openai.codex");

    // Starting a new_chat exposes transient "new:..." target without sessionTitle so first prompt lands in the new blank chat
    const newAck = await core.handle(
      { type: "task.action", messageId: "new-1", taskId: second.taskId, agentBrand: "ChatGPT", action: "new_chat" },
      "iphone-1",
    );
    expect(newAck?.type === "delivery.ack" && newAck.ok).toBe(true);
    const snapAfterNew = await core.snapshot();
    const newTask = snapAfterNew.agents.find((a) => a.agentBrand === "ChatGPT")!.tasks[0]!;
    expect(newTask.taskId).toBe("new:com.openai.codex");

    const sendNewAck = await core.handle(
      { type: "task.send", messageId: "send-new-1", taskId: newTask.taskId, agentBrand: "ChatGPT", text: "新问题", autoSubmit: true },
      "iphone-1",
    );
    expect(sendNewAck?.type === "delivery.ack" && sendNewAck.ok).toBe(true);
    expect(injector.last?.sessionTitle).toBeUndefined();
  });

  it.skipIf(!canBind)("terminates and reconnects when relay goes silent past heartbeatTimeoutMs (sleep/half-open recovery)", async () => {
    const relay = createRelayServer({ port: 0, rateLimitPerSecond: 20, heartbeatMs: 60_000 });
    await new Promise((r) => relay.server.once("listening", r));
    const relayUrl = relay.address()!;

    const injector = new MockDesktopInjector();
    injector.windows = [{ appName: "Antigravity", bundleId: "com.google.antigravity", windowTitles: ["vpad"] }];
    const core = new DesktopCore({ injector, desktopState: isolatedState });
    const pairing = await createPairing("http://127.0.0.1:5173/", relayUrl);

    let joins = 0;
    let resolveRejoined!: () => void;
    const rejoined = new Promise<void>((res) => {
      resolveRejoined = res;
    });

    const daemon = startDesktopDaemon({
      core,
      pairing,
      relayUrl,
      snapshotIntervalMs: 30,
      heartbeatTimeoutMs: 90,
      reconnectBaseMs: 20,
      reconnectMaxMs: 60,
      onStatus: (ev) => {
        if (ev === "joined") {
          joins += 1;
          if (joins === 2) resolveRejoined();
        }
      },
    });
    await daemon.ready;
    await rejoined;
    expect(joins).toBeGreaterThanOrEqual(2);

    await daemon.close();
    await relay.close();
  });

  it.skipIf(!canBind)("does not let a late initial snapshot from a dropped socket clear the replacement socket timer", async () => {
    const relay = createRelayServer({ port: 0, rateLimitPerSecond: 20, heartbeatMs: 60_000 });
    await new Promise((r) => relay.server.once("listening", r));
    const relayUrl = relay.address()!;

    const injector = new MockDesktopInjector();
    injector.windows = [{ appName: "Antigravity", bundleId: "com.google.antigravity", windowTitles: ["vpad"] }];
    const core = new DesktopCore({ injector, desktopState: isolatedState });
    const origSnapshot = core.snapshot.bind(core);
    let calls = 0;
    let releaseFirstSnapshot!: () => void;
    const firstSnapshotBlocked = new Promise<void>((res) => {
      releaseFirstSnapshot = res;
    });
    core.snapshot = async () => {
      calls += 1;
      const snap = await origSnapshot();
      if (calls === 1) await firstSnapshotBlocked;
      return snap;
    };

    const pairing = await createPairing("http://127.0.0.1:5173/", relayUrl);
    let joins = 0;
    let resolveSecondJoin!: () => void;
    let resolveThirdJoin!: () => void;
    const secondJoin = new Promise<void>((res) => {
      resolveSecondJoin = res;
    });
    const thirdJoin = new Promise<void>((res) => {
      resolveThirdJoin = res;
    });

    const daemon = startDesktopDaemon({
      core,
      pairing,
      relayUrl,
      snapshotIntervalMs: 30,
      heartbeatTimeoutMs: 110,
      reconnectBaseMs: 20,
      reconnectMaxMs: 60,
      onStatus: (ev) => {
        if (ev === "joined") {
          joins += 1;
          if (joins === 2) resolveSecondJoin();
          if (joins === 3) resolveThirdJoin();
        }
      },
    });

    // Wait until socket 1 has joined (while its snapshot() is still blocked), then drop socket 1
    await new Promise<void>((res) => {
      const check = setInterval(() => {
        if (joins >= 1) {
          clearInterval(check);
          res();
        }
      }, 10);
    });
    let readySettledEarly = false;
    void daemon.ready.then(() => {
      readySettledEarly = true;
    });
    const room = relay.rooms.get(pairing.roomId)!;
    for (const entry of [...room.clients]) entry.ws.terminate();

    // Even if socket 1's snapshot releases during disconnect backoff, ready must NOT settle early!
    releaseFirstSnapshot();
    await new Promise((r) => setTimeout(r, 10));
    expect(readySettledEarly).toBe(false);

    // Socket 2 joins cleanly; ready resolves on socket 2 and socket 2's heartbeat watchdog triggers socket 3!
    await secondJoin;
    await daemon.ready;
    await thirdJoin;
    expect(joins).toBeGreaterThanOrEqual(3);

    await daemon.close();
    await relay.close();
  });

  it.skipIf(!canBind)("flushes a fresh cached snapshot immediately when mobile joins while AX refresh is still slow", async () => {
    const relay = createRelayServer({ port: 0, rateLimitPerSecond: 20 });
    await new Promise((r) => relay.server.once("listening", r));
    const relayUrl = relay.address()!;

    const injector = new MockDesktopInjector();
    injector.windows = [{ appName: "Antigravity", bundleId: "com.google.antigravity", windowTitles: ["vpad"], observedStatus: "idle" }];
    const core = new DesktopCore({ injector, desktopState: isolatedState });
    const origSnapshot = core.snapshot.bind(core);
    let snapshotCalls = 0;
    let releaseSlow!: () => void;
    const slowRefresh = new Promise<void>((res) => {
      releaseSlow = res;
    });
    core.snapshot = async () => {
      snapshotCalls += 1;
      const snap = await origSnapshot();
      if (snapshotCalls >= 2) await slowRefresh;
      return snap;
    };

    const pairing = await createPairing("http://127.0.0.1:5173/", relayUrl);
    const daemon = startDesktopDaemon({ core, pairing, relayUrl, snapshotIntervalMs: 60_000 });
    await daemon.ready;

    const keys = await deriveDirectionKeys(pairing.secretKey, pairing.roomId);
    const ws = new WebSocket(relayUrl);
    await new Promise<void>((res, rej) => {
      ws.once("open", () => res());
      ws.once("error", rej);
    });
    const queue: string[] = [];
    const waiters: Array<(msg: string) => void> = [];
    ws.on("message", (d) => {
      const s = d.toString("utf8");
      const w = waiters.shift();
      if (w) w(s);
      else queue.push(s);
    });
    const next = () => (queue.length > 0 ? Promise.resolve(queue.shift()!) : new Promise<string>((res) => waiters.push(res)));
    ws.send(JSON.stringify({ type: "join", roomId: pairing.roomId, roomToken: pairing.roomToken, role: "mobile", deviceId: "iphone-fast" }));
    expect(JSON.parse(await next()).type).toBe("joined");

    // Must receive cached host.snapshot IMMEDIATELY even though snapshot call #2 is still blocked!
    const snap = await decryptEnvelope(JSON.parse(await next()) as EncryptedEnvelope, keys["desktop-to-mobile"]);
    expect(snap.type).toBe("host.snapshot");

    releaseSlow();
    ws.close();
    await daemon.close();
    await relay.close();
  });
});

describe("desktop state snapshots", () => {
  const app = { appName: "Antigravity", bundleId: "com.google.antigravity" };
  const pendingApproval = { summary: "Approval", approveLabel: "Allow", rejectLabel: "Deny" };

  it("limits generic Antigravity activity hints to hidden windows but allows visible Codex CLI work", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "vpad-hidden-"));
    const now = Date.now();
    try {
      const logs = join(homeDir, ".gemini/antigravity/brain/test/.system_generated/logs");
      mkdirSync(logs, { recursive: true });
      const transcript = join(logs, "transcript.jsonl");
      writeFileSync(transcript, '{"status":"RUNNING"}\n');
      utimesSync(transcript, now / 1000, now / 1000);
      const injector = new MockDesktopInjector();
      const core = new DesktopCore({ injector, desktopState: { homeDir, now } });
      const primary = async () => (await core.snapshot()).agents[0]!.tasks[0]!;
      expect((await core.snapshot()).agents).toEqual([]);
      injector.windows = [{ ...app, windowTitles: [] }];
      expect(await primary()).toMatchObject({ status: "busy", statusSource: "local_state" });
      injector.windows = [{ ...app, windowTitles: ["A"] }];
      expect(await primary()).toMatchObject({ status: "idle", statusSource: "unknown" });
      injector.windows = [{ ...app, windowTitles: ["A"], observedStatus: "idle", pendingApproval }];
      const idle = await primary();
      expect(idle).toMatchObject({ status: "idle", statusSource: "ax_ui" });
      expect(idle).not.toHaveProperty("pendingApproval");
      injector.windows = [{ appName: "Claude", bundleId: "com.anthropic.claudefordesktop", windowTitles: [] }];
      expect(await primary()).toMatchObject({ status: "idle", statusSource: "unknown" });

      // Background CLI exec turns still report busy even when Codex.app desktop window sits idle.
      const codexLog = join(homeDir, ".codex/sessions/exec.jsonl");
      mkdirSync(join(homeDir, ".codex/sessions"), { recursive: true });
      writeFileSync(codexLog, JSON.stringify({ type: "event_msg", payload: { type: "item_completed" } }) + "\n");
      utimesSync(codexLog, now / 1000, now / 1000);
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(join(homeDir, ".codex/state_5.sqlite"));
      try {
        db.exec("CREATE TABLE threads (archived INTEGER, updated_at_ms INTEGER, rollout_path TEXT)");
        db.prepare("INSERT INTO threads VALUES (0, ?, ?)").run(now, codexLog);
      } finally {
        db.close();
      }
      injector.windows = [{ appName: "Codex", bundleId: "com.openai.codex", windowTitles: ["Codex"], observedStatus: "idle" }];
      expect(await primary()).toMatchObject({ status: "busy", statusSource: "local_state" });
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("keeps visible Antigravity busy across AX idle while delegated jobs run, without masking approvals", async () => {
    const homeDir = mkdtempSync(join(tmpdir(), "vpad-visible-"));
    const now = Date.now();
    try {
      const logs = join(homeDir, ".gemini/antigravity/brain/test/.system_generated/logs");
      mkdirSync(logs, { recursive: true });
      const transcript = join(logs, "transcript.jsonl");
      const injector = new MockDesktopInjector();
      const core = new DesktopCore({ injector, desktopState: { homeDir, now } });
      const visible = { ...app, windowTitles: ["Live", "Other"] };
      const tasks = async () => (await core.snapshot()).agents[0]!.tasks;
      const created_at = new Date(now - 120_000).toISOString();
      const events: TranscriptStep[] = [
        { type: "PLANNER_RESPONSE", tool_calls: [{ name: "run_command" }, { name: "invoke_subagent" }] },
        { type: "GENERIC", status: "RUNNING", created_at, content: "Tool is running as a background task with task id: test/task-8" },
        { type: "GENERIC", status: "DONE", created_at, content: '{"conversationId":"child"}' },
        { type: "PLANNER_RESPONSE", status: "DONE" },
      ];
      function save(age: number) {
        writeFileSync(transcript, events.map(r => JSON.stringify(r)).join("\n"));
        utimesSync(transcript, (now - age) / 1000, (now - age) / 1000);
      }
      save(120_000);
      injector.windows = [{ ...visible, observedStatus: "busy" }];
      expect((await tasks())[0]).toMatchObject({ status: "busy", statusSource: "ax_ui" });
      injector.windows = [{ ...visible, observedStatus: "idle" }];
      const [primary, other] = await tasks();
      expect(primary).toMatchObject({ status: "busy", statusSource: "local_state", activitySummary: "等待后台任务：执行命令 · 等待子代理：1 位" });
      expect(other).toMatchObject({ status: "idle", statusSource: "unknown" });
      injector.windows = [{ ...visible, observedStatus: "waiting", pendingApproval }];
      expect((await tasks())[0]).toMatchObject({ status: "waiting", statusSource: "ax_ui", pendingApproval, activitySummary: "Approval" });
      injector.windows = [{ ...visible, observedStatus: "idle" }];
      events.push({ type: "SYSTEM_MESSAGE", status: "DONE", content: 'Task id "test/task-8" finished with result:' });
      save(0);
      expect((await tasks())[0]).toMatchObject({ status: "busy", activitySummary: "等待子代理：1 位" });
      events.push({ type: "SYSTEM_MESSAGE", status: "DONE", content: "[Message] sender=child content=report" });
      save(0);
      expect((await tasks())[0]).toMatchObject({ status: "idle", statusSource: "ax_ui" });
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  it("keeps a single AX prompt on the first live session across reorders, with stable new-chat snapshots", async () => {
    const injector = new MockDesktopInjector();
    const core = new DesktopCore({ injector, desktopState: isolatedState });
    core.trust.trust("phone");
    const win = { ...app, windowTitles: ["Main"], sessions: ["A", "B"] };
    injector.windows = [{ ...win, observedStatus: "busy" }];
    const tasks = async () => (await core.snapshot()).agents[0]!.tasks;
    const initial = await tasks();
    expect(initial[0]).toMatchObject({ title: "A", status: "busy", statusSource: "ax_ui" });
    injector.windows = [{ ...win, sessions: ["B", "C", "A"], observedStatus: "waiting", pendingApproval }];
    const current = await tasks();
    expect(current[0]).toMatchObject({ title: "B", status: "waiting", statusSource: "ax_ui", pendingApproval });
    expect(current.slice(1).every(t => t.status === "idle" && t.statusSource === "unknown" && !t.pendingApproval)).toBe(true);
    expect(current[0]!.taskId).toBe(initial[1]!.taskId);
    await core.handle({
      type: "task.action", action: "new_chat", messageId: "new", taskId: current[0]!.taskId, agentBrand: app.appName,
    }, "phone");
    injector.windows = [{ ...win, observedStatus: "busy" }];
    const afterNew = await tasks();
    expect(afterNew[0]).toMatchObject({ taskId: "new:com.google.antigravity", status: "waiting" });
    expect(afterNew.slice(1).every(t => t.status === "idle" && !t.pendingApproval)).toBe(true);
    expect(await tasks()).toEqual(afterNew);
  });

  it("preserves the observed window under the encrypted relay frame limit", async () => {
    const injector = new MockDesktopInjector();
    const core = new DesktopCore({ injector, desktopState: isolatedState });
    const windowTitles = Array.from({ length: 140 }, (_, i) => String(i) + "字".repeat(200));
    injector.windows = [{ ...app, windowTitles, observedStatus: "waiting", pendingApproval }];
    const snapshot = await core.snapshot();
    const tasks = snapshot.agents[0]!.tasks;
    expect(tasks[0]).toMatchObject({ status: "waiting", statusSource: "ax_ui", pendingApproval });
    expect(tasks.length).toBeLessThan(100);
    expect(tasks.slice(1).every(t => t.status === "idle" && !t.pendingApproval)).toBe(true);
    const key = (await deriveDirectionKeys(new Uint8Array(32), "room"))["desktop-to-mobile"];
    const frame = await encryptEnvelope(snapshot, { roomId: "room", direction: "desktop-to-mobile", key, seq: 1 });
    expect(Buffer.byteLength(JSON.stringify(frame))).toBeLessThanOrEqual(MAX_RELAY_FRAME_BYTES);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 2500);
    try {
      expect(await core.snapshot()).toEqual(snapshot);
    } finally {
      clock.mockRestore();
    }
  });

  it("dispatches encrypted sends and controls, ACKs first, and forces a fresh snapshot only on success", async () => {
    // Only substitute the socket transport. Both directions still use real encrypted protocol frames.
    class Loopback extends EventEmitter {
      static readonly OPEN = 1;
      readonly readyState = Loopback.OPEN;
      send(text: string) { this.emit("outbound", text); }
      close() { this.emit("close", 1000); }
    }
    const socket = new Loopback();
    const injector = new MockDesktopInjector();
    const win = { ...app, windowTitles: ["Main"], sessions: ["A", "B"] };
    injector.windows = [{ ...win, observedStatus: "idle" }];
    const core = new DesktopCore({ injector, desktopState: isolatedState });
    const snapshots = vi.spyOn(core, "snapshot");
    const pairing = await createPairing();
    const keys = await deriveDirectionKeys(pairing.secretKey, pairing.roomId);
    const replay = new SessionReplayRegistry();
    const nextFrame = async () => {
      const [frame] = await once(socket, "outbound");
      return decryptEnvelope(JSON.parse(frame), keys["desktop-to-mobile"], replay);
    };
    let seq = 0;
    const dispatch = async (message: TaskSend | TaskAction) => {
      const frame = await encryptEnvelope(message, {
        roomId: pairing.roomId, senderId: "phone", sessionNonce: "mobile", seq: ++seq,
        direction: "mobile-to-desktop", key: keys["mobile-to-desktop"],
      });
      const ack = nextFrame();
      socket.emit("message", Buffer.from(JSON.stringify(frame)));
      return ack;
    };
    const refresh = async (delay: number) => {
      const before = snapshots.mock.calls.length;
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(snapshots).toHaveBeenCalledTimes(before);
      const frame = nextFrame();
      await vi.advanceTimersByTimeAsync(1);
      const snapshot = await frame;
      expect(snapshot.type).toBe("host.snapshot");
      return (snapshot as HostSnapshot).agents[0]!.tasks[0]!;
    };
    vi.resetModules();
    vi.doMock("ws", () => ({ WebSocket: class extends Loopback { constructor() { super(); return socket; } } }));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    let daemon: ReturnType<typeof startDesktopDaemon> | undefined;
    try {
      const { startDesktopDaemon: start } = await import("./daemon.js");
      daemon = start({ core, pairing, relayUrl: "ws://localhost", snapshotIntervalMs: 60_000 });
      const initial = nextFrame();
      socket.emit("message", Buffer.from('{"type":"joined"}'));
      await daemon.ready;
      const taskId = ((await initial) as HostSnapshot).agents[0]!.tasks[0]!.taskId;
      const sent = vi.spyOn(socket, "send");
      await vi.advanceTimersByTimeAsync(14_999);
      await daemon.pushSnapshot(false);
      expect(sent).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await daemon.pushSnapshot(false);
      expect(sent).toHaveBeenCalledTimes(1);

      // A slow poll cannot finish after a forced refresh and restore a stale prompt.
      let release!: () => void;
      const blocked = new Promise<void>(resolve => { release = resolve; });
      const actual = DesktopCore.prototype.snapshot.bind(core);
      snapshots.mockImplementationOnce(async () => {
        const snapshot = await actual();
        await blocked;
        return snapshot;
      });
      const beforePoll = snapshots.mock.calls.length;
      const poll = daemon.pushSnapshot(false);
      const overlappingPoll = daemon.pushSnapshot(false);
      const forced = daemon.pushSnapshot(true);
      expect(snapshots).toHaveBeenCalledTimes(beforePoll + 1);
      release();
      await Promise.all([poll, overlappingPoll, forced]);
      expect(snapshots).toHaveBeenCalledTimes(beforePoll + 2);
      expect(sent).toHaveBeenCalledTimes(2);

      const target = { taskId, agentBrand: app.appName };
      const sendAck = await dispatch({ ...target, type: "task.send", messageId: "send", text: "test", autoSubmit: true });
      expect(sendAck).toMatchObject({ type: "delivery.ack", messageId: "send", ok: true });
      injector.windows = [{ ...win, observedStatus: "waiting", pendingApproval }];
      expect(await refresh(700)).toMatchObject({ status: "waiting", statusSource: "ax_ui", pendingApproval });

      for (const action of ["approve", "reject", "interrupt", "new_chat"] as const) {
        if (action === "reject") {
          injector.windows = [{ ...win, observedStatus: "waiting", pendingApproval }];
          await daemon.pushSnapshot(true);
        }
        const ack = await dispatch({ ...target, type: "task.action", messageId: action, action });
        expect(ack).toMatchObject({ type: "delivery.ack", messageId: action, ok: true });
        expect(injector.lastAction).toMatchObject({ ...app, action, windowTitle: "Main", sessionTitle: "A" });
        injector.windows = [{ ...win, observedStatus: "idle" }];
        const task = await refresh(450);
        expect(task.status).toBe(action === "new_chat" ? "waiting" : "idle");
        expect(task).not.toHaveProperty("pendingApproval");
      }
      const before = snapshots.mock.calls.length;
      await dispatch({ ...target, type: "task.action", messageId: "enter", action: "enter" });
      injector.mode = "missing";
      const failure = await dispatch({ ...target, type: "task.action", messageId: "stale", action: "approve" });
      expect(failure).toMatchObject({ type: "delivery.ack", ok: false, reasonCode: "TARGET_NOT_FOUND" });
      await vi.advanceTimersByTimeAsync(1000);
      expect(snapshots).toHaveBeenCalledTimes(before);
    } finally {
      await daemon?.close();
      vi.useRealTimers();
      vi.doUnmock("ws");
      vi.resetModules();
    }
  });
});
