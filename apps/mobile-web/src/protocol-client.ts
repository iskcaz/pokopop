import {
  decryptEnvelope,
  deriveDirectionKeys,
  derivePairingCode,
  deriveRoomToken,
  encryptEnvelope,
  randomSessionNonce,
  SessionReplayRegistry,
  type EncryptedEnvelope,
  type ProtocolMessage,
} from "@vpad/protocol";

export interface Pairing {
  roomId: string;
  secretKey: string;
  relay?: string;
  hostId?: string;
  roomToken?: string;
  pageUrl?: string;
  adminToken?: string;
}

export type TransportKind = "lan" | "relay";

export interface ResolvedEndpoint {
  url: string;
  transport: TransportKind;
}

export type EndpointResolver = (pairing: Pairing, preferLan: boolean) => Promise<ResolvedEndpoint | null>;

const PAIRING_STORAGE_KEY = "vpad.pairing";
const DEVICE_ID_STORAGE_KEY = "vpad.deviceId";
let memoryDeviceId: string | undefined;

function safeGetStorage(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeSetStorage(key: string, value: string): boolean {
  try {
    localStorage.setItem(key, value);
    return true;
  } catch {
    return false;
  }
}

function safeRemoveStorage(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore storage restrictions */
  }
}

function isNativePlatform(): boolean {
  try {
    return (globalThis as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor?.isNativePlatform?.() === true;
  } catch {
    return false;
  }
}

export function parsePairingString(raw: string): Pairing | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let pageUrl: string | undefined;
  const hasHash = trimmed.includes("#");
  let parsedUrl: URL | undefined;
  try {
    parsedUrl = new URL(trimmed);
  } catch {
    parsedUrl = undefined;
  }
  if (parsedUrl) {
    if (!hasHash) return null;
    if (parsedUrl.protocol === "http:" || parsedUrl.protocol === "https:") {
      pageUrl = `${parsedUrl.origin}${parsedUrl.pathname}`;
    }
  }
  const hashPart = hasHash ? trimmed.slice(trimmed.indexOf("#") + 1) : trimmed.replace(/^#/, "");
  if (!hashPart) return null;
  const params = new URLSearchParams(hashPart);
  const roomId = params.get("room");
  const secretKey = params.get("key");
  const relay = params.get("relay");
  if (!roomId || !secretKey || !relay) return null;
  return pageUrl ? { roomId, secretKey, relay, pageUrl } : { roomId, secretKey, relay };
}

/**
 * Formats a shareable URL for browser/secondary devices.
 * SECURITY: adminToken is intentionally NEVER included so shared links cannot elevate privileges.
 */
export function formatPairingUrl(pairing: Pairing, currentHref?: string): string {
  if (!pairing.relay) return "";
  const hash = new URLSearchParams({
    room: pairing.roomId,
    key: pairing.secretKey,
    relay: pairing.relay,
  }).toString();
  if (currentHref) {
    try {
      const current = new URL(currentHref);
      if (current.protocol === "http:" || current.protocol === "https:") {
        return `${current.origin}${current.pathname}#${hash}`;
      }
    } catch {
      /* ignore invalid currentHref */
    }
  }
  if (pairing.pageUrl) {
    try {
      const saved = new URL(pairing.pageUrl);
      if (saved.protocol === "http:" || saved.protocol === "https:") {
        return `${saved.origin}${saved.pathname}#${hash}`;
      }
    } catch {
      /* ignore malformed pageUrl */
    }
  }
  try {
    const relayUrl = new URL(pairing.relay);
    if ((relayUrl.protocol === "ws:" || relayUrl.protocol === "wss:") && relayUrl.pathname.endsWith("/vpad-ws")) {
      const httpProto = relayUrl.protocol === "wss:" ? "https:" : "http:";
      const basePath = relayUrl.pathname.slice(0, -"/vpad-ws".length) + "/vpad/";
      return `${httpProto}//${relayUrl.host}${basePath}#${hash}`;
    }
  } catch {
    /* fall back to portable hash fragment */
  }
  return `#${hash}`;
}

export function savePairing(pairing: Pairing): boolean {
  // Native admin credentials belong in the iOS Keychain. This guard protects
  // callers outside App.tsx from accidentally persisting them in WebView storage.
  if (pairing.adminToken && isNativePlatform()) return false;
  return safeSetStorage(PAIRING_STORAGE_KEY, JSON.stringify(pairing));
}

export function readPairingFromHash(): Pairing | null {
  if (!location.hash) return null;
  const parsed = parsePairingString(location.hash);
  if (!parsed) return null;
  if (location.protocol === "http:" || location.protocol === "https:") {
    parsed.pageUrl = `${location.origin}${location.pathname}`;
  }
  history.replaceState(null, document.title, `${location.pathname}${location.search}`);
  savePairing(parsed);
  return parsed;
}

export function loadPairing(): Pairing | null {
  try {
    return JSON.parse(safeGetStorage(PAIRING_STORAGE_KEY) ?? "null") as Pairing | null;
  } catch {
    return null;
  }
}

export function getOrCreateDeviceId(): string {
  const existing = safeGetStorage(DEVICE_ID_STORAGE_KEY);
  if (existing) return existing;
  if (memoryDeviceId) return memoryDeviceId;
  const fresh = crypto.randomUUID();
  memoryDeviceId = fresh;
  safeSetStorage(DEVICE_ID_STORAGE_KEY, fresh);
  return fresh;
}

export function clearPairing(): void {
  safeRemoveStorage(PAIRING_STORAGE_KEY);
}

export async function getPairingShortCode(pairing: Pairing): Promise<string> {
  return derivePairingCode(pairing.roomId, pairing.secretKey);
}

const FATAL_RELAY_ERRORS = new Set(["DESKTOP_REQUIRED", "ROOM_TOKEN_INVALID", "MOBILE_LIMIT", "DESKTOP_EXISTS"]);
const CLOSE_REPLACED = 4001;
const LAN_OPEN_TIMEOUT_MS = 2200;

export class EncryptedSocket {
  private socket: WebSocket | undefined = undefined;
  private sequence = 0;
  // Lazily generated inside connect() so constructing EncryptedSocket on plain HTTP never throws synchronously.
  private sessionNonce = "";
  private deviceId = "";
  private closed = false;
  private connecting = false;
  private connectEpoch = 0;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  private connectTimer: ReturnType<typeof setTimeout> | undefined = undefined;
  private outboundChain: Promise<void> = Promise.resolve();
  private readonly replay = new SessionReplayRegistry();
  private keys: Awaited<ReturnType<typeof deriveDirectionKeys>> | undefined = undefined;
  private currentTransport: TransportKind | undefined = undefined;
  private skipLanOnce = false;

  constructor(
    private readonly pairing: Pairing,
    private readonly onMessage: (message: ProtocolMessage) => void,
    private readonly onState: (relayOnline: boolean, desktopOnline: boolean, transport?: TransportKind) => void,
    private readonly onError?: (code: string) => void,
    private readonly resolveEndpoint?: EndpointResolver,
  ) {}

  get transport(): TransportKind | undefined {
    return this.currentTransport;
  }

  private clearConnectTimer(): void {
    if (this.connectTimer) {
      clearTimeout(this.connectTimer);
      this.connectTimer = undefined;
    }
  }

  private scheduleReconnect(immediate = false): void {
    if (this.closed || this.reconnectTimer) return;
    const delay = immediate ? 0 : Math.min(10_000, 800 * 2 ** this.reconnectAttempt);
    if (!immediate) this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (!this.closed) void this.connect().catch(() => undefined);
    }, delay);
  }

  async reconnectNow(force = false): Promise<void> {
    if (this.closed) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.clearConnectTimer();
    this.reconnectAttempt = 0;
    this.skipLanOnce = false;
    if (force) {
      this.connectEpoch += 1;
      this.connecting = false;
      const stale = this.socket;
      if (stale) {
        this.socket = undefined;
        this.currentTransport = undefined;
        this.onState(false, false, undefined);
        try {
          stale.close();
        } catch {
          /* ignore close errors on half-open sockets */
        }
      }
    }
    return this.connect();
  }

  private async pickEndpoint(): Promise<ResolvedEndpoint | null> {
    const preferLan = !this.skipLanOnce;
    this.skipLanOnce = false;
    if (this.resolveEndpoint) {
      const resolved = await this.resolveEndpoint(this.pairing, preferLan).catch(() => null);
      if (resolved) return resolved;
    }
    if (this.pairing.relay) {
      return { url: this.pairing.relay, transport: "relay" };
    }
    return null;
  }

  async connect(): Promise<void> {
    if (this.closed || this.connecting) return;
    if (this.socket && (this.socket.readyState === WebSocket.OPEN || this.socket.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.connecting = true;
    const epoch = ++this.connectEpoch;
    let roomToken: string;
    let target: ResolvedEndpoint | null;
    try {
      this.keys = await deriveDirectionKeys(this.pairing.secretKey, this.pairing.roomId);
      roomToken = this.pairing.roomToken ?? (await deriveRoomToken(this.pairing.roomId, this.pairing.secretKey));
      target = await this.pickEndpoint();
    } finally {
      if (this.connectEpoch === epoch) this.connecting = false;
    }
    if (this.closed || this.connectEpoch !== epoch) return;
    if (!target) {
      this.currentTransport = undefined;
      this.onState(false, false, undefined);
      this.scheduleReconnect();
      return;
    }
    this.deviceId = getOrCreateDeviceId();
    // Fresh sessionNonce on every connection prevents seq collisions after page reload or reconnect.
    this.sessionNonce = randomSessionNonce();
    this.sequence = 0;

    const ws = new WebSocket(target.url);
    const transport = target.transport;
    let joined = false;
    this.socket = ws;
    this.currentTransport = transport;

    if (transport === "lan" && this.pairing.relay) {
      this.clearConnectTimer();
      this.connectTimer = setTimeout(() => {
        if (this.socket === ws && !joined && !this.closed) {
          this.skipLanOnce = true;
          try {
            ws.close();
          } catch {
            /* ignore close errors on hanging LAN socket */
          }
        }
      }, LAN_OPEN_TIMEOUT_MS);
    }

    ws.onopen = () => {
      if (this.socket !== ws) return;
      ws.send(
        JSON.stringify({
          type: "join",
          roomId: this.pairing.roomId,
          roomToken,
          role: "mobile",
          deviceId: this.deviceId,
        }),
      );
    };

    ws.onclose = (event) => {
      if (this.socket !== ws) return;
      this.clearConnectTimer();
      this.socket = undefined;
      this.currentTransport = undefined;
      this.onState(false, false, undefined);
      if (event.code === CLOSE_REPLACED) {
        // Another tab on the same device took over: stop reconnecting to prevent infinite ping-pong.
        this.closed = true;
        this.onError?.("REPLACED");
        return;
      }
      if (!this.closed) {
        // If a LAN attempt failed or dropped while a public relay fallback exists, switch immediately once.
        if (transport === "lan" && this.pairing.relay) {
          this.skipLanOnce = true;
          this.scheduleReconnect(true);
        } else {
          this.scheduleReconnect();
        }
      }
    };

    ws.onmessage = async (event) => {
      if (this.socket !== ws) return;
      try {
        const rawText = typeof event.data === "string" ? event.data : await (event.data as Blob).text();
        if (this.socket !== ws) return;
        const parsed = JSON.parse(rawText) as Record<string, unknown>;
        if (parsed.type === "joined") {
          joined = true;
          this.clearConnectTimer();
          this.reconnectAttempt = 0;
          this.onState(true, parsed.desktopOnline !== false, transport);
          return;
        }
        if (parsed.type === "peer.status" && parsed.role === "desktop") {
          this.onState(true, Boolean(parsed.online), transport);
          return;
        }
        if (parsed.type === "error") {
          const code = String(parsed.code ?? "UNKNOWN");
          this.onError?.(code);
          if (FATAL_RELAY_ERRORS.has(code)) {
            ws.close();
          }
          return;
        }
        const message = await decryptEnvelope(
          parsed as unknown as EncryptedEnvelope,
          this.keys!["desktop-to-mobile"],
          this.replay,
        );
        if (this.socket !== ws) return;
        this.onMessage(message);
      } catch {
        /* ignore malformed or replayed frames */
      }
    };
  }

  send(message: ProtocolMessage): Promise<void> {
    const task = this.outboundChain.then(async () => {
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN || !this.keys) {
        throw new Error("socket offline");
      }
      const envelope = await encryptEnvelope(message, {
        roomId: this.pairing.roomId,
        direction: "mobile-to-desktop",
        senderId: this.deviceId,
        sessionNonce: this.sessionNonce,
        seq: ++this.sequence,
        key: this.keys["mobile-to-desktop"],
      });
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
        throw new Error("socket offline");
      }
      this.socket.send(JSON.stringify(envelope));
    });
    this.outboundChain = task.catch(() => undefined);
    return task;
  }

  close(): void {
    this.closed = true;
    this.clearConnectTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    this.socket?.close();
    this.socket = undefined;
    this.currentTransport = undefined;
  }
}
