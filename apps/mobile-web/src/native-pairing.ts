import type { Pairing } from "./protocol-client.js";

export interface LanHost {
  id: string;
  name: string;
  hostId: string;
}

export interface LanPairingTicket {
  requestId: string;
  hostName: string;
  code: string;
}

export interface LanPairingPollResult {
  status: "pending" | "rejected" | "expired" | "approved";
  pairing?: {
    roomId?: string;
    secretKey?: string;
    relay?: string;
    pageUrl?: string;
    hostId?: string;
    adminToken?: string;
  };
}

export interface QrScanResult {
  value?: string;
  cancelled?: boolean;
  denied?: boolean;
}

export interface PluginListenerHandle {
  remove(): Promise<void> | void;
}

export interface NativePairingPlugin {
  // Capacitor 9 cap.addListener returns a synchronous handle rather than a Promise.
  addListener(
    eventName: "hostsChanged",
    listener: (data: { hosts?: LanHost[] }) => void,
  ): PluginListenerHandle | Promise<PluginListenerHandle>;
  startDiscovery(): Promise<void>;
  stopDiscovery(): Promise<void>;
  startLanPairing(options: {
    id: string;
    deviceId: string;
    deviceName: string;
  }): Promise<LanPairingTicket>;
  startLanPairingDirect?(options: {
    host: string;
    port: number;
    hostId: string;
    hostName?: string;
    deviceId: string;
    deviceName: string;
  }): Promise<LanPairingTicket>;
  pollLanPairing(options: { requestId: string }): Promise<LanPairingPollResult>;
  cancelLanPairing(options: { requestId: string }): Promise<void>;
  scanQr(): Promise<QrScanResult>;
  saveSecurePairing?(options: { pairing: Pairing }): Promise<{ ok?: boolean }>;
  loadSecurePairing?(): Promise<{ pairing?: unknown }>;
  clearSecurePairing?(): Promise<{ ok?: boolean }>;
  resolveLanHost?(options: { hostId: string }): Promise<{ url?: string | null }>;
}

interface CapacitorWindow {
  Capacitor?: {
    isNativePlatform?: () => boolean;
    Plugins?: {
      PokeDeckPairing?: Partial<NativePairingPlugin>;
      Haptics?: {
        notification?: (options: { type: "SUCCESS" | "WARNING" | "ERROR" }) => Promise<void>;
      };
    };
  };
}

export function getNativePairingPlugin(win: unknown = globalThis.window): NativePairingPlugin | null {
  const cap = (win as CapacitorWindow | undefined)?.Capacitor;
  if (!cap?.isNativePlatform?.()) return null;
  const plugin = cap.Plugins?.PokeDeckPairing;
  if (
    !plugin ||
    typeof plugin.addListener !== "function" ||
    typeof plugin.startDiscovery !== "function" ||
    typeof plugin.stopDiscovery !== "function" ||
    typeof plugin.startLanPairing !== "function" ||
    typeof plugin.pollLanPairing !== "function" ||
    typeof plugin.cancelLanPairing !== "function" ||
    typeof plugin.scanQr !== "function"
  ) {
    return null;
  }
  return plugin as NativePairingPlugin;
}

export function formatSasCode(code: string): string {
  const digits = code.replace(/\s+/g, "");
  if (digits.length === 6) return `${digits.slice(0, 3)} ${digits.slice(3)}`;
  return code.trim();
}

export function guessDeviceName(userAgent = globalThis.navigator?.userAgent ?? ""): string {
  if (/iPad/i.test(userAgent)) return "iPad";
  if (/iPhone/i.test(userAgent)) return "iPhone";
  if (/Android/i.test(userAgent)) return "Android";
  return "手机";
}

export interface LanDiscoveryCode {
  host: string;
  port: number;
  hostId: string;
  hostName?: string;
}

function privateIpv4(value: string): boolean {
  const parts = value.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  return parts[0] === 10 ||
    (parts[0] === 172 && parts[1]! >= 16 && parts[1]! <= 31) ||
    (parts[0] === 192 && parts[1] === 168);
}

/** Parse a keyless desktop LAN discovery code and reject all credential-bearing or public URLs. */
export function parseLanDiscoveryUri(raw: string): LanDiscoveryCode | null {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return null; }
  if (url.protocol !== "pokopop:" || url.hostname.toLowerCase() !== "lan" || url.pathname !== "" ||
      url.username || url.password || url.hash || url.searchParams.size < 3 || url.searchParams.size > 4) return null;
  const allowed = new Set(["ip", "port", "hostId", "name"]);
  const seen = new Set<string>();
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key) || seen.has(key)) return null;
    seen.add(key);
  }
  if (!["ip", "port", "hostId"].every((key) => seen.has(key))) return null;
  const host = url.searchParams.get("ip")?.trim() ?? "";
  const portRaw = url.searchParams.get("port") ?? "";
  const hostId = url.searchParams.get("hostId")?.trim() ?? "";
  if (!privateIpv4(host) || host.split(".").map(Number).join(".") !== host || !/^[0-9a-f]{12}$/i.test(hostId)) return null;
  if (!/^[1-9][0-9]{0,4}$/.test(portRaw)) return null;
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const hostNameRaw = url.searchParams.get("name")?.trim() ?? "";
  return hostNameRaw ? { host, port, hostId: hostId.toLowerCase(), hostName: hostNameRaw.slice(0, 64) } :
    { host, port, hostId: hostId.toLowerCase() };
}

export function normalizeLanPairing(raw: LanPairingPollResult["pairing"]): Pairing | null {
  if (!raw || typeof raw !== "object") return null;
  const roomId = typeof raw.roomId === "string" ? raw.roomId.trim() : "";
  const secretKey = typeof raw.secretKey === "string" ? raw.secretKey.trim() : "";
  const relayRaw = typeof raw.relay === "string" ? raw.relay.trim() : "";
  const hostId = typeof raw.hostId === "string" && raw.hostId.trim() ? raw.hostId.trim() : undefined;
  const adminToken =
    typeof raw.adminToken === "string" && raw.adminToken.trim().length >= 16 && raw.adminToken.trim().length <= 128
      ? raw.adminToken.trim()
      : undefined;
  if (!roomId || !secretKey) return null;

  let relay: string | undefined;
  if (relayRaw) {
    try {
      const relayUrl = new URL(relayRaw);
      if (relayUrl.protocol !== "ws:" && relayUrl.protocol !== "wss:") return null;
      relay = relayRaw;
    } catch {
      return null;
    }
  }
  if (!relay && !hostId) return null;

  let pageUrl: string | undefined;
  if (typeof raw.pageUrl === "string" && raw.pageUrl.trim()) {
    try {
      const parsed = new URL(raw.pageUrl.trim());
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        pageUrl = `${parsed.origin}${parsed.pathname}`;
      }
    } catch {
      pageUrl = undefined;
    }
  }

  return {
    roomId,
    secretKey,
    ...(relay ? { relay } : {}),
    ...(hostId ? { hostId } : {}),
    ...(pageUrl ? { pageUrl } : {}),
    ...(adminToken ? { adminToken } : {}),
  };
}

const SECURE_STORAGE_TIMEOUT_MS = 2000;

async function withTimeout<T>(promise: Promise<T>, fallback: T, ms = SECURE_STORAGE_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function saveSecurePairing(
  pairing: Pairing,
  win: unknown = globalThis.window,
): Promise<boolean> {
  const plugin = getNativePairingPlugin(win);
  if (!plugin?.saveSecurePairing) return false;
  try {
    const result = await withTimeout(
      Promise.resolve(plugin.saveSecurePairing({ pairing })),
      { ok: false },
    );
    return result?.ok !== false;
  } catch {
    return false;
  }
}

export async function loadSecurePairing(win: unknown = globalThis.window): Promise<Pairing | null> {
  const plugin = getNativePairingPlugin(win);
  if (!plugin?.loadSecurePairing) return null;
  try {
    const result = await withTimeout(
      Promise.resolve(plugin.loadSecurePairing()),
      { pairing: undefined },
    );
    const raw = result?.pairing as LanPairingPollResult["pairing"] | undefined;
    return normalizeLanPairing(raw);
  } catch {
    return null;
  }
}

export async function clearSecurePairing(win: unknown = globalThis.window): Promise<boolean> {
  const plugin = getNativePairingPlugin(win);
  if (!plugin?.clearSecurePairing) return false;
  try {
    const res = await withTimeout(
      Promise.resolve(plugin.clearSecurePairing()).then(() => true),
      false,
    );
    return res;
  } catch {
    return false;
  }
}

export async function resolveLanDirectUrl(
  hostId: string,
  win: unknown = globalThis.window,
): Promise<string | null> {
  const plugin = getNativePairingPlugin(win);
  if (!plugin?.resolveLanHost || !hostId.trim()) return null;
  try {
    const result = await plugin.resolveLanHost({ hostId: hostId.trim() });
    const url = typeof result?.url === "string" ? result.url.trim() : "";
    if (!url) return null;
    const parsed = new URL(url);
    if ((parsed.protocol !== "ws:" && parsed.protocol !== "wss:") || parsed.pathname !== "/vpad-lan") return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function extractPluginError(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "message" in error) {
    const message = String((error as { message?: unknown }).message ?? "").trim();
    if (message) return message;
  }
  if (typeof error === "string" && error.trim()) return error.trim();
  return fallback;
}

export function triggerSuccessHaptic(win: unknown = globalThis.window): void {
  const cap = (win as CapacitorWindow | undefined)?.Capacitor;
  if (!cap?.isNativePlatform?.()) return;
  void cap.Plugins?.Haptics?.notification?.({ type: "SUCCESS" }).catch(() => {});
}
