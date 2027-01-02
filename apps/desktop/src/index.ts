import { createHash } from "node:crypto";
import {
  agentTaskSchema,
  adminResponseSchema,
  SessionReplayRegistry, decryptEnvelope, type EncryptedEnvelope,
  type AdminRequest,
  type AdminResponse,
  type HostHealth,
  audioTranscriptSchema,
  deliveryAckSchema,
  hostSnapshotSchema,
  MAX_RELAY_FRAME_BYTES,
  pendingApprovalSchema,
  utf8ByteLength,
  type AgentTask,
  type AudioTranscribeChunk,
  type DeliveryAck,
  type HostSnapshot,
  type ProtocolMessage,
} from "@vpad/protocol";
import { AppPolicy, createPairing, DeviceTrustStore } from "./pairing.js";
import { discoverAll } from "./discovery.js";
import { MockDesktopInjector, type DesktopInjector, type RunningAppWindow } from "./injector.js";
import { detectDesktopState, type DesktopStateOptions } from "./desktop-state.js";
import { AudioChunkAssembler, type LocalAsrProvider } from "./local-asr.js";

export * from "./pairing.js";
export { startLanPairingServer, type LanPairingOptions } from "./lan-pairing.js";
export * from "./discovery.js";
export * from "./injector.js";
export * from "./desktop-state.js";
export * from "./hooks.js";
export * from "./daemon.js";
export { AudioChunkAssembler, createMacLocalAsr, type LocalAsrProvider, type LocalAsrWorker } from "./local-asr.js";

const MAX_DISPLAY_TITLE_CHARS = 160;

export interface DesktopRuntimeState {
  lanDirectReady: boolean;
  relayConnected: boolean;
  pairingLocked: boolean;
  onlineMobileCount: number;
  onPairingLockChange?: (locked: boolean) => void;
  onDeviceRevoked?: (deviceId: string) => void;
}

interface DesktopTransport {
  ready(): boolean;
  getMobileCount(): number;
  disconnectDevice(deviceId: string): void;
}

export interface DesktopCoreOptions {
  onPairingLockChange?: (locked: boolean) => void;
  getRuntimeState?: () => DesktopRuntimeState;
  hostId?: string;
  hostName?: string;
  fixturesRoot?: string;
  injector?: DesktopInjector;
  desktopState?: DesktopStateOptions;
  trustStorePath?: string;
  localAsr?: LocalAsrProvider;
}

interface ResolvedTargetRecord {
  appName: string;
  bundleId?: string;
  pid?: number;
  windowTitle?: string;
  sessionTitle?: string;
  windowIndex?: number;
}

function stableWindowTaskId(bundleId: string, appName: string, windowTitle: string, occurrence = 0, pid?: number): string {
  // Only Windows needs the process identity to distinguish equal window
  // titles in separate processes. Keep previously issued macOS IDs stable.
  const identity = bundleId.startsWith("win:") && pid !== undefined ? `${bundleId}::${pid}` : bundleId || appName;
  const key = `${identity}::${windowTitle}::${occurrence}`;
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 12);
  return `win:${bundleId || appName}:${digest}`;
}

function clipTitle(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= MAX_DISPLAY_TITLE_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_DISPLAY_TITLE_CHARS - 1)}…`;
}

const unobserved = { status: "idle", statusSource: "unknown" } as const;

function isCodexApp(win: Pick<RunningAppWindow, "appName" | "bundleId">): boolean {
  return win.bundleId === "com.openai.codex" || win.bundleId === "win:codex.exe" || win.bundleId === "win:chatgpt.exe"
    || win.appName === "Codex" || win.appName === "ChatGPT";
}

function activeTaskState(win: RunningAppWindow, options?: DesktopStateOptions) {
  const local = detectDesktopState(win, options);
  const hasBackgroundWork = isCodexApp(win) || win.bundleId === "com.google.antigravity" || win.bundleId === "win:antigravity.exe";
  if (win.observedStatus !== undefined) {
    if (win.observedStatus === "idle" && hasBackgroundWork) {
      // Background CLI turns and delegated Antigravity work can outlive the visible stop button.
      if (local && local.status !== "idle") return local;
    }
    const state = {
      status: win.observedStatus,
      statusSource: "ax_ui",
      ...(local?.activitySummary ? { activitySummary: local.activitySummary } : {}),
    } as const;
    if (win.observedStatus === "waiting" && win.pendingApproval) {
      // A malformed optional summary must not hide the whole task.
      const prompt = pendingApprovalSchema.safeParse(win.pendingApproval);
      if (prompt.success) {
        return {
          ...state,
          pendingApproval: prompt.data,
          ...(prompt.data.summary ? { activitySummary: prompt.data.summary } : {}),
        };
      }
    }
    return state;
  }
  if (win.windowTitles.length === 0 || hasBackgroundWork) {
    if (local && (win.windowTitles.length === 0 || local.status !== "idle")) return local;
  }
  return local?.activitySummary ? { ...unobserved, activitySummary: local.activitySummary } : unobserved;
}

export class DesktopCore {
  readonly trust: DeviceTrustStore;
  // One registry for both ingress paths. Changing transport must not make a duplicate valid again.
  private readonly inboundReplay = new SessionReplayRegistry();

  decryptMobile(envelope: EncryptedEnvelope, key: CryptoKey) {
    return decryptEnvelope(envelope, key, this.inboundReplay);
  }

  private readonly transports = new Map<"lan" | "relay", DesktopTransport>();
  private pairingLocked: boolean | undefined;
  readonly policy = new AppPolicy();
  readonly injector: DesktopInjector;
  readonly hostId: string;
  readonly hostName: string;
  private readonly targetMap = new Map<string, ResolvedTargetRecord>();
  private readonly firstSeenAt = new Map<string, number>();
  private readonly pendingNewChatApps = new Set<string>();
  private serialChain: Promise<unknown> = Promise.resolve();
  private readonly recentAcks = new Map<string, DeliveryAck>();
  private readonly maxRecentAcks = 256;
  private readonly audioAssembler = new AudioChunkAssembler();

  constructor(private readonly options: DesktopCoreOptions = {}) {
    this.trust = new DeviceTrustStore(options.trustStorePath);
    this.injector = options.injector ?? new MockDesktopInjector();
    this.hostId = options.hostId ?? "host-local";
    this.hostName = options.hostName ?? (process.platform === "win32" ? "PokoPop Windows" : "PokoPop Mac");
  }

  async pairing(pageBase?: string, relayUrl?: string) {
    return createPairing(pageBase, relayUrl);
  }

  pairDevice(deviceId: string, providedCode: string, expectedCode: string): boolean {
    return Boolean(this.trust.trustWithPairingCode(deviceId, providedCode, expectedCode));
  }

  /** Serialize all OS-level focus/clipboard/keystroke actions to eliminate concurrent clipboard clobbering. */
  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serialChain.then(fn, fn);
    this.serialChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  private rememberAck(ack: DeliveryAck): DeliveryAck {
    this.recentAcks.set(ack.messageId, ack);
    if (this.recentAcks.size > this.maxRecentAcks) {
      const oldest = this.recentAcks.keys().next().value;
      if (oldest !== undefined) this.recentAcks.delete(oldest);
    }
    return ack;
  }

  private stableTimestamp(taskId: string, fallback: number): number {
    const existing = this.firstSeenAt.get(taskId);
    if (existing !== undefined) return existing;
    this.firstSeenAt.set(taskId, fallback);
    return fallback;
  }

  attachTransport(kind: "lan" | "relay", transport: DesktopTransport): () => void {
    this.transports.set(kind, transport);
    return () => {
      if (this.transports.get(kind) === transport) this.transports.delete(kind);
    };
  }

  private runtime(): DesktopRuntimeState {
    if (this.options.getRuntimeState) {
      const external = this.options.getRuntimeState();
      return { ...external, pairingLocked: this.pairingLocked ?? external.pairingLocked };
    }
    const lan = this.transports.get("lan");
    const relay = this.transports.get("relay");
    return {
      lanDirectReady: lan?.ready() ?? false,
      relayConnected: relay?.ready() ?? false,
      onlineMobileCount: (lan?.getMobileCount() ?? 0) + (relay?.getMobileCount() ?? 0),
      pairingLocked: this.pairingLocked ?? false,
    };
  }

  setPairingLocked(locked: boolean): void {
    if (this.pairingLocked === locked) return;
    this.options.onPairingLockChange?.(locked);
    this.pairingLocked = locked;
    this.options.getRuntimeState?.().onPairingLockChange?.(locked);
  }

  isPairingLocked(): boolean {
    return this.runtime().pairingLocked;
  }

  connectionCapabilities() {
    const state = this.runtime();
    return {
      lanDirect: state.lanDirectReady,
      pairingLocked: state.pairingLocked,
      onlineMobileCount: state.onlineMobileCount,
      trustedDeviceCount: this.trust.trustedCount(),
    };
  }

  private async health(): Promise<HostHealth> {
    const helper = await this.injector.health?.().catch(() => undefined);
    const state = this.runtime();
    const localAsrReady = Boolean(this.options.localAsr?.isAvailable());
    return {
      helperReady: helper?.helperReady ?? false,
      accessibilityGranted: helper?.accessibilityGranted ?? null,
      localAsrReady,
      ...(localAsrReady && this.options.localAsr ? { localAsrEngine: this.options.localAsr.engineName } : {}),
      lanDirectReady: state.lanDirectReady, relayConnected: state.relayConnected,
      pairingLocked: state.pairingLocked, onlineMobileCount: state.onlineMobileCount,
      trustedDeviceCount: this.trust.trustedCount(),
    };
  }

  private async manage(request: AdminRequest, deviceId: string): Promise<AdminResponse> {
    const { requestId, action, targetDeviceId, locked, adminToken } = request;
    const reply = (fields: Partial<AdminResponse>) => adminResponseSchema.parse({
      type: "admin.response", requestId, action, ok: true, reasonCode: "OK", ...fields,
    });
    const deny = (reasonCode: AdminResponse["reasonCode"]) => reply({ ok: false, reasonCode });
    if (!this.trust.isTrusted(deviceId)) return deny("UNPAIRED");
    const canManageDevices = this.trust.verifyAdminToken(deviceId, adminToken);
    if (action === "host_health") return reply({ health: await this.health(), canManageDevices });
    if (action !== "list_devices" && !canManageDevices) return deny("FORBIDDEN");
    if (action === "set_pairing_lock") {
      if (locked === undefined) return deny("INVALID_TARGET");
      this.setPairingLocked(locked);
      return reply({ pairingLocked: locked, canManageDevices });
    }
    if (action === "revoke_device") {
      if (targetDeviceId === deviceId) return deny("CANNOT_REVOKE_SELF");
      if (!targetDeviceId || !this.trust.isTrusted(targetDeviceId)) return deny("INVALID_TARGET");
      this.trust.revoke(targetDeviceId);
      for (const transport of this.transports.values()) transport.disconnectDevice(targetDeviceId);
      this.runtime().onDeviceRevoked?.(targetDeviceId);
    }
    const devices = this.trust.list()
      .sort((a, b) => (b.lastSeenAt ?? b.trustedAt) - (a.lastSeenAt ?? a.trustedAt))
      .map(({ adminTokenHash: _hidden, ...d }) => ({
        ...d, role: d.role ?? "member", clientType: d.clientType ?? "unknown", isCurrent: d.deviceId === deviceId,
      }));
    return reply({ devices, canManageDevices, pairingLocked: this.isPairingLocked() });
  }

  async snapshot(context: { transport?: "lan" | "relay"; callerDeviceId?: string } = {}): Promise<HostSnapshot> {
    this.trust.refresh();
    const candidates: Array<{ task: Record<string, unknown>; target: ResolvedTargetRecord }> = [];
    if (this.options.fixturesRoot) {
      for (const task of await discoverAll(this.options.fixturesRoot)) {
        if (!this.policy.isAllowed(task.agentBrand, task.bundleId)) continue;
        const { summary: _summary, ...rest } = task;
        candidates.push({
          task: {
            ...rest,
            title: clipTitle(task.title) || task.agentBrand,
            ...(task.windowTitle ? { windowTitle: clipTitle(task.windowTitle) } : {}),
            autoSubmitDefault: task.autoSubmitDefault && this.policy.autoSubmit(task.agentBrand, task.bundleId),
          },
          target: {
            appName: task.agentBrand,
            ...(task.bundleId ? { bundleId: task.bundleId } : {}),
          },
        });
      }
    }

    const desktopWindows = await this.injector.listWindows();
    const now = Date.now();
    const primaryIds = new Set<string>();
    for (const win of desktopWindows) {
      if (!this.policy.isAllowed(win.appName, win.bundleId)) continue;
      const isBrowser =
        win.bundleId === "com.google.Chrome" ||
        win.appName === "Google Chrome" ||
        win.appName === "豆包浏览器";
      const submitDefault = this.policy.autoSubmit(win.appName, win.bundleId);
      const primaryWindowTitle = win.windowTitles[0];
      const appKey = win.bundleId || win.appName;
      const firstIndex = candidates.length;
      // The helper puts the observed window/session first. Never copy its controls to other sessions.
      const stateFor = (taskId: string) => {
        if (candidates.length !== firstIndex) return unobserved;
        primaryIds.add(taskId);
        if (taskId.startsWith("new:")) return { status: "waiting", statusSource: "unknown" } as const;
        return activeTaskState(win, this.options.desktopState);
      };
      if (win.sessions && win.sessions.length > 0) {
        if (this.pendingNewChatApps.has(appKey)) {
          const newTaskId = `new:${appKey}`;
          candidates.push({
            task: {
              taskId: newTaskId,
              agentBrand: win.appName,
              title: "当前新会话（直接发送）",
              sourceType: isBrowser ? "browser" : "desktop",
              ...stateFor(newTaskId),
              ...(primaryWindowTitle ? { windowTitle: clipTitle(primaryWindowTitle) } : {}),
              ...(win.bundleId ? { bundleId: win.bundleId } : {}),
              autoSubmitDefault: submitDefault,
              updatedAt: this.stableTimestamp(newTaskId, now + 1000),
            },
            target: {
              appName: win.appName,
              ...(win.bundleId ? { bundleId: win.bundleId } : {}),
              ...(win.pid !== undefined ? { pid: win.pid } : {}),
              ...(primaryWindowTitle ? { windowTitle: primaryWindowTitle } : {}),
            },
          });
        }
        const sessionCounts = new Map<string, number>();
        for (const rawSession of win.sessions) {
          if (!rawSession.trim()) continue;
          const occ = sessionCounts.get(rawSession) ?? 0;
          sessionCounts.set(rawSession, occ + 1);
          const taskId = stableWindowTaskId(win.bundleId, win.appName, `session::${rawSession}`, occ, win.pid);
          const display = occ === 0 ? clipTitle(rawSession) : `${clipTitle(rawSession)} (#${occ + 1})`;
          candidates.push({
            task: {
              taskId,
              agentBrand: win.appName,
              title: display,
              sourceType: isBrowser ? "browser" : "desktop",
              ...stateFor(taskId),
              ...(primaryWindowTitle ? { windowTitle: clipTitle(primaryWindowTitle) } : {}),
              ...(win.bundleId ? { bundleId: win.bundleId } : {}),
              autoSubmitDefault: submitDefault,
              updatedAt: this.stableTimestamp(taskId, now),
            },
            target: {
              appName: win.appName,
              ...(win.bundleId ? { bundleId: win.bundleId } : {}),
              ...(win.pid !== undefined ? { pid: win.pid } : {}),
              ...(primaryWindowTitle ? { windowTitle: primaryWindowTitle } : {}),
              sessionTitle: rawSession,
            },
          });
        }
      } else if (win.windowTitles.length === 0) {
        const taskId = stableWindowTaskId(win.bundleId, win.appName, "", 0, win.pid);
        candidates.push({
          task: {
            taskId,
            agentBrand: win.appName,
            title: clipTitle(win.appName) || "Desktop",
            sourceType: isBrowser ? "browser" : "desktop",
            ...stateFor(taskId),
            ...(win.bundleId ? { bundleId: win.bundleId } : {}),
            autoSubmitDefault: submitDefault,
            updatedAt: this.stableTimestamp(taskId, now),
          },
          target: {
            appName: win.appName,
            ...(win.bundleId ? { bundleId: win.bundleId } : {}),
            ...(win.pid !== undefined ? { pid: win.pid } : {}),
          },
        });
      } else {
        const titleCounts = new Map<string, number>();
        for (const rawTitle of win.windowTitles) {
          if (!rawTitle.trim()) continue;
          const occ = titleCounts.get(rawTitle) ?? 0;
          titleCounts.set(rawTitle, occ + 1);
          const taskId = stableWindowTaskId(win.bundleId, win.appName, rawTitle, occ, win.pid);
          const display = occ === 0 ? clipTitle(rawTitle) : `${clipTitle(rawTitle)} (#${occ + 1})`;
          candidates.push({
            task: {
              taskId,
              agentBrand: win.appName,
              title: display,
              sourceType: isBrowser ? "browser" : "desktop",
              ...stateFor(taskId),
              windowTitle: clipTitle(rawTitle),
              ...(win.bundleId ? { bundleId: win.bundleId } : {}),
              autoSubmitDefault: submitDefault,
              updatedAt: this.stableTimestamp(taskId, now),
            },
            target: {
              appName: win.appName,
              ...(win.bundleId ? { bundleId: win.bundleId } : {}),
              ...(win.pid !== undefined ? { pid: win.pid } : {}),
              windowTitle: rawTitle,
              windowIndex: occ,
            },
          });
        }
      }
    }

    // Validate each task individually so one malformed entry never breaks the entire snapshot.
    const validEntries: Array<{ task: AgentTask; target: ResolvedTargetRecord }> = [];
    for (const entry of candidates) {
      const parsed = agentTaskSchema.safeParse(entry.task);
      if (parsed.success) {
        validEntries.push({ task: parsed.data, target: entry.target });
      }
    }

    // Keep discovery times even for trimmed tasks, or every poll will promote them as "new".
    const discoveredIds = new Set(validEntries.map(({ task }) => task.taskId));
    for (const id of this.firstSeenAt.keys()) {
      if (!discoveredIds.has(id)) this.firstSeenAt.delete(id);
    }

    // Budget the complete JSON (including groups) before encryption and Base64 expansion.
    const maxSnapshotPlaintextBytes = Math.floor((MAX_RELAY_FRAME_BYTES - 2048) * 0.72);
    const health = await this.health();
    const snapshot: HostSnapshot = {
      type: "host.snapshot",
      hostId: this.hostId,
      hostName: this.hostName,
      capabilities: {
        localAsr: health.localAsrReady,
        ...(health.localAsrEngine ? { localAsrEngine: health.localAsrEngine } : {}),
        helperReady: health.helperReady,
        accessibilityGranted: health.accessibilityGranted,
        lanDirect: health.lanDirectReady,
        pairingLocked: health.pairingLocked,
        trustedDeviceCount: health.trustedDeviceCount,
        onlineMobileCount: health.onlineMobileCount,
        ...(context.transport ? { transport: context.transport } : {}),
        ...(context.callerDeviceId ? { callerRole: this.trust.getRole(context.callerDeviceId) } : {}),
      },
      agents: [],
    };
    let bytes = utf8ByteLength(JSON.stringify(snapshot));
    const grouped = new Map<string, AgentTask[]>();
    this.targetMap.clear();
    // A newer sidebar entry is not necessarily the current session. Keep the active target through trimming.
    validEntries.sort(({ task: a }, { task: b }) =>
      Number(primaryIds.has(b.taskId)) - Number(primaryIds.has(a.taskId)) || b.updatedAt - a.updatedAt,
    );
    for (const { task, target } of validEntries.slice(0, 100)) {
      const { agentBrand } = task;
      const tasks = grouped.get(agentBrand) ?? [];
      const group = { agentBrand, tasks };
      const groupBytes = tasks.length ? 0 : utf8ByteLength(JSON.stringify(group));
      const extraBytes = groupBytes + utf8ByteLength(JSON.stringify(task)) + 1; // comma
      if (bytes + extraBytes > maxSnapshotPlaintextBytes) break;
      bytes += extraBytes;
      if (!tasks.length) {
        grouped.set(agentBrand, tasks);
        snapshot.agents.push(group);
      }
      tasks.push(task);
      this.targetMap.set(task.taskId, target);
    }
    return hostSnapshotSchema.parse(snapshot);
  }

  private resolveTarget(taskId: string): (ResolvedTargetRecord & { missingTask?: false }) | { appName: ""; missingTask: true } {
    const target = this.targetMap.get(taskId);
    if (!target) {
      // Fail closed: never fall back to phone-claimed agentBrand when taskId is missing or stale.
      return { appName: "", missingTask: true };
    }
    return target;
  }

  private async handleAudioChunk(message: AudioTranscribeChunk, deviceId: string): Promise<ProtocolMessage | undefined> {
    const assembled = this.audioAssembler.accept(deviceId, message);
    if (assembled.status === "pending") return undefined;
    if (assembled.status === "error") {
      return audioTranscriptSchema.parse({
        type: "audio.transcript",
        requestId: message.requestId,
        ok: false,
        reasonCode: assembled.reasonCode,
      });
    }
    const localAsr = this.options.localAsr;
    if (!localAsr?.isAvailable()) {
      return audioTranscriptSchema.parse({
        type: "audio.transcript",
        requestId: message.requestId,
        ok: false,
        reasonCode: "ASR_UNAVAILABLE",
      });
    }
    try {
      const result = await localAsr.transcribe(assembled.audio, assembled.mime);
      return audioTranscriptSchema.parse({
        type: "audio.transcript",
        requestId: message.requestId,
        ok: true,
        text: result.text,
        engine: localAsr.engineName,
        durationMs: result.durationMs,
      });
    } catch {
      return audioTranscriptSchema.parse({
        type: "audio.transcript",
        requestId: message.requestId,
        ok: false,
        reasonCode: "ASR_FAILED",
      });
    }
  }

  async handle(message: ProtocolMessage, deviceId: string): Promise<ProtocolMessage | undefined> {
    this.trust.touch(deviceId);
    if (message.type === "admin.request") return this.manage(message, deviceId);
    if (!this.trust.isTrusted(deviceId)) {
      if (message.type === "audio.transcribe.chunk") {
        return audioTranscriptSchema.parse({
          type: "audio.transcript",
          requestId: message.requestId,
          ok: false,
          reasonCode: "UNPAIRED",
        });
      }
      return message.type === "task.send" || message.type === "task.action"
        ? deliveryAckSchema.parse({
            type: "delivery.ack",
            messageId: message.messageId,
            ok: false,
            reasonCode: "UNPAIRED",
          })
        : undefined;
    }

    // Audio inference runs outside the OS-action serial chain so a long decode never stalls focus or delivery.
    if (message.type === "audio.transcribe.chunk") return this.handleAudioChunk(message, deviceId);

    if (message.type === "host.ping" && !message.pong) {
      return { type: "host.ping", ts: Date.now(), role: "desktop", pong: true };
    }

    return this.enqueue(async () => {
      // A queued operation may outlive its authorization.
      this.trust.refresh();
      if (!this.trust.isTrusted(deviceId)) {
        if (message.type === "task.send" || message.type === "task.action") {
          return deliveryAckSchema.parse({ type: "delivery.ack", messageId: message.messageId, ok: false, reasonCode: "UNPAIRED" });
        }
        return undefined;
      }
      if (message.type === "task.focus") {
        const target = this.resolveTarget(message.taskId);
        if (!target.missingTask && this.policy.isAllowed(target.appName, target.bundleId)) {
          if (!message.taskId.startsWith("new:")) {
            this.pendingNewChatApps.delete(target.bundleId || target.appName);
          }
          await this.injector.focusWindow({
            appName: target.appName,
            ...(target.bundleId ? { bundleId: target.bundleId } : {}),
            ...(target.pid !== undefined ? { pid: target.pid } : {}),
            ...(target.windowTitle ? { windowTitle: target.windowTitle } : {}),
            ...(target.sessionTitle ? { sessionTitle: target.sessionTitle } : {}),
          });
        }
        return undefined;
      }

      if (message.type === "task.send") {
        const cached = this.recentAcks.get(message.messageId);
        if (cached) return cached;

        const target = this.resolveTarget(message.taskId);
        if (target.missingTask) {
          return this.rememberAck(
            deliveryAckSchema.parse({
              type: "delivery.ack",
              messageId: message.messageId,
              ok: false,
              reasonCode: "TARGET_NOT_FOUND",
            }),
          );
        }
        if (!this.policy.isAllowed(target.appName, target.bundleId)) {
          return this.rememberAck(
            deliveryAckSchema.parse({
              type: "delivery.ack",
              messageId: message.messageId,
              ok: false,
              reasonCode: "NOT_WHITELISTED",
            }),
          );
        }
        // Desktop policy acts as an upper bound: autoSubmit only fires if BOTH phone requested it AND desktop allows it.
        const effectiveAutoSubmit = Boolean(message.autoSubmit) && this.policy.autoSubmit(target.appName, target.bundleId);
        const result = await this.injector.inject({
          appName: target.appName,
          ...(target.bundleId ? { bundleId: target.bundleId } : {}),
          ...(target.pid !== undefined ? { pid: target.pid } : {}),
          ...(target.windowTitle ? { windowTitle: target.windowTitle } : {}),
          ...(target.sessionTitle ? { sessionTitle: target.sessionTitle } : {}),
          text: message.text,
          autoSubmit: effectiveAutoSubmit,
        });
        if (result.ok && message.taskId.startsWith("new:")) {
          this.pendingNewChatApps.delete(target.bundleId || target.appName);
        }
        return this.rememberAck(
          deliveryAckSchema.parse({
            type: "delivery.ack",
            messageId: message.messageId,
            ok: result.ok,
            ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
            ...(result.detail ? { detail: result.detail } : {}),
          }),
        );
      }

      if (message.type === "task.action") {
        const cached = this.recentAcks.get(message.messageId);
        if (cached) return cached;

        const target = this.resolveTarget(message.taskId);
        if (target.missingTask) {
          return this.rememberAck(
            deliveryAckSchema.parse({
              type: "delivery.ack",
              messageId: message.messageId,
              ok: false,
              reasonCode: "TARGET_NOT_FOUND",
            }),
          );
        }
        if (!this.policy.isAllowed(target.appName, target.bundleId)) {
          return this.rememberAck(
            deliveryAckSchema.parse({
              type: "delivery.ack",
              messageId: message.messageId,
              ok: false,
              reasonCode: "NOT_WHITELISTED",
            }),
          );
        }
        const result = await this.injector.sendAction({
          appName: target.appName,
          ...(target.bundleId ? { bundleId: target.bundleId } : {}),
          ...(target.pid !== undefined ? { pid: target.pid } : {}),
          ...(target.windowTitle ? { windowTitle: target.windowTitle } : {}),
          ...(target.sessionTitle ? { sessionTitle: target.sessionTitle } : {}),
          action: message.action,
        });
        if (result.ok && message.action === "new_chat") {
          this.pendingNewChatApps.add(target.bundleId || target.appName);
        }
        return this.rememberAck(
          deliveryAckSchema.parse({
            type: "delivery.ack",
            messageId: message.messageId,
            ok: result.ok,
            ...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
            ...(result.detail ? { detail: result.detail } : {}),
          }),
        );
      }

      return undefined;
    });
  }
}

export const DESKTOP_PACKAGE_READY = "1.0.0-draft" as const;
