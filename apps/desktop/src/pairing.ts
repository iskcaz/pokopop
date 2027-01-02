import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  derivePairingCode, deriveRoomToken, randomSecretKey, toBase64, trustedDeviceInfoSchema,
  type DeviceRole, type DeviceClientType,
} from "@vpad/protocol";
import QRCode from "qrcode";

export const DEFAULT_PAIRING_WINDOW_MS = 5 * 60_000;
const ADMIN_TOKEN_HASH_RE = /^[0-9a-f]{64}$/;

export function hashAdminToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function generateAdminToken(): string {
  return randomBytes(32).toString("base64url");
}

export interface PairingCredentials {
  roomId: string;
  secretKey: string;
  roomToken: string;
  pairingCode: string;
  createdAt: number;
  expiresAt: number;
}

export interface TrustedDevice {
  deviceId: string;
  trustedAt: number;
  revokedAt?: number;
  role?: DeviceRole;
  clientType?: DeviceClientType;
  deviceName?: string;
  lastSeenAt?: number;
  adminTokenHash?: string;
}

export type DeviceMetadata = Pick<TrustedDevice, "role" | "clientType" | "deviceName" | "adminTokenHash">;

export async function renderPairingQr(url: string): Promise<string> {
  return QRCode.toString(url, { type: "terminal", small: true });
}

export async function writePairingQrPng(url: string, filePath: string): Promise<void> {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${randomUUID()}.tmp`;
  const png = await QRCode.toBuffer(url, { width: 320, margin: 2 });
  writeFileSync(tmp, png, { mode: 0o600, flag: "wx" });
  renameSync(tmp, filePath);
}

export async function createPairing(
  pageBase = "http://localhost:5173/",
  relayUrl = "ws://127.0.0.1:8787",
  pairingWindowMs = DEFAULT_PAIRING_WINDOW_MS,
): Promise<PairingCredentials & { url: string; qr: string }> {
  const roomId = randomUUID();
  const secretKey = randomSecretKey();
  const secret = toBase64(secretKey);
  const [roomToken, pairingCode] = await Promise.all([
    deriveRoomToken(roomId, secretKey),
    derivePairingCode(roomId, secretKey),
  ]);
  const createdAt = Date.now();
  const expiresAt = createdAt + pairingWindowMs;
  const url = new URL(pageBase);
  url.hash = new URLSearchParams({ room: roomId, key: secret, relay: relayUrl }).toString();
  const qr = await renderPairingQr(url.toString());
  return { roomId, secretKey: secret, roomToken, pairingCode, createdAt, expiresAt, url: url.toString(), qr };
}

export class DeviceTrustStore {
  private readonly devices = new Map<string, TrustedDevice>();
  private readonly lastSavedActivity = new Map<string, number>();
  private revision: string | undefined;

  constructor(private readonly storePath?: string) {
    if (storePath) this.refresh();
  }

  // The doctor CLI can revoke/promote while the daemon is running. Check for
  // an atomic file replacement before authorizing or persisting activity.
  private fileRevision(): string | undefined {
    if (!this.storePath) return;
    const stat = statSync(this.storePath, { throwIfNoEntry: false });
    return stat && `${stat.ino}/${stat.mtimeMs}/${stat.size}`;
  }

  refresh(): void {
    if (!this.storePath) return;
    const revision = this.fileRevision();
    if (revision === this.revision) return;
    if (revision === undefined) throw new Error("Trust store disappeared");
    this.loadFromFile(this.storePath);
    this.revision = revision;
  }

  private save(item: TrustedDevice): void {
    if (this.storePath) {
      mkdirSync(dirname(this.storePath), { recursive: true, mode: 0o700 });
      // A competing doctor/daemon update must never resurrect a revoked device.
      // Serialize writers, and fail closed if this update was based on a stale copy.
      const lock = this.storePath + ".lock";
      writeFileSync(lock, String(process.pid), { mode: 0o600, flag: "wx" });
      try {
        if (this.fileRevision() !== this.revision) throw new Error("Trust store changed during update");
        const tmp = `${this.storePath}.tmp.${randomUUID()}`;
        const entries = new Map(this.devices);
        entries.set(item.deviceId, item);
        writeFileSync(tmp, JSON.stringify([...entries.values()], null, 2) + "\n", { mode: 0o600, flag: "wx" });
        renameSync(tmp, this.storePath);
        this.revision = this.fileRevision();
      } finally {
        unlinkSync(lock);
      }
    }
    this.devices.set(item.deviceId, item);
    if (item.lastSeenAt !== undefined) this.lastSavedActivity.set(item.deviceId, item.lastSeenAt);
    else this.lastSavedActivity.delete(item.deviceId);
  }

  loadFromFile(filePath: string): void {
    const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!Array.isArray(raw)) throw new Error("Invalid trust store");
    // Never discard a malformed revocation list and reopen QR enrollment.
    const stored = trustedDeviceInfoSchema.omit({ isCurrent: true });
    const records = raw.map((entry) => {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("Invalid trust store entry");
      const { adminTokenHash, ...rest } = entry as Record<string, unknown>;
      if (adminTokenHash !== undefined && (typeof adminTokenHash !== "string" || !ADMIN_TOKEN_HASH_RE.test(adminTokenHash))) {
        throw new Error("Invalid adminTokenHash");
      }
      const parsed = stored.parse({ role: "member", clientType: "unknown", ...rest });
      return { ...parsed, ...(adminTokenHash !== undefined ? { adminTokenHash } : {}) };
    });
    this.devices.clear();
    this.lastSavedActivity.clear();
    for (const record of records) {
      const item: TrustedDevice = {
        deviceId: record.deviceId, trustedAt: record.trustedAt, role: record.role, clientType: record.clientType,
        ...(record.deviceName !== undefined ? { deviceName: record.deviceName } : {}),
        ...(record.revokedAt !== undefined ? { revokedAt: record.revokedAt } : {}),
        ...(record.lastSeenAt !== undefined ? { lastSeenAt: record.lastSeenAt } : {}),
        ...(record.adminTokenHash !== undefined ? { adminTokenHash: record.adminTokenHash } : {}),
      };
      this.devices.set(item.deviceId, item);
      if (item.lastSeenAt !== undefined) this.lastSavedActivity.set(item.deviceId, item.lastSeenAt);
    }
  }

  trust(deviceId: string, meta: DeviceMetadata = {}): TrustedDevice {
    this.refresh();
    const existing = this.devices.get(deviceId);
    const name = meta.deviceName ?? existing?.deviceName;
    const role: DeviceRole = meta.role ?? "member";
    if (meta.adminTokenHash !== undefined && !ADMIN_TOKEN_HASH_RE.test(meta.adminTokenHash)) {
      throw new Error("Invalid adminTokenHash");
    }
    const adminTokenHash = role === "admin" ? (meta.adminTokenHash ?? existing?.adminTokenHash) : undefined;
    const publicItem = {
      deviceId, trustedAt: Date.now(),
      role, clientType: meta.clientType ?? existing?.clientType ?? "unknown",
      ...(name !== undefined ? { deviceName: name.slice(0, 64) } : {}),
    };
    trustedDeviceInfoSchema.parse(publicItem);
    const item: TrustedDevice = {
      ...publicItem,
      ...(adminTokenHash !== undefined ? { adminTokenHash } : {}),
    };
    this.save(item);
    return { ...item };
  }

  trustIfNotRevoked(deviceId: string, allowNewDevice = true): boolean {
    this.refresh();
    if (this.devices.has(deviceId)) return this.isTrusted(deviceId);
    if (!allowNewDevice) return false;
    this.trust(deviceId, { role: "member", clientType: "web" });
    return true;
  }

  revoke(deviceId: string): void {
    this.refresh();
    const existing = this.devices.get(deviceId) ?? { deviceId, trustedAt: 0 };
    this.save({ ...existing, revokedAt: Date.now() });
  }

  isRevoked(deviceId: string): boolean {
    return this.devices.get(deviceId)?.revokedAt !== undefined;
  }

  getRole(deviceId: string): DeviceRole {
    return this.isTrusted(deviceId) ? this.devices.get(deviceId)?.role ?? "member" : "member";
  }

  isAdmin(deviceId: string): boolean {
    return this.getRole(deviceId) === "admin";
  }

  verifyAdminToken(deviceId: string, token?: string): boolean {
    if (!this.isAdmin(deviceId)) return false;
    const storedHash = this.devices.get(deviceId)?.adminTokenHash;
    if (!storedHash) return true;
    if (typeof token !== "string" || token.length < 16 || token.length > 128) return false;
    const provided = Buffer.from(hashAdminToken(token), "hex");
    const expected = Buffer.from(storedHash, "hex");
    return provided.length === expected.length && timingSafeEqual(provided, expected);
  }

  setRole(deviceId: string, role: DeviceRole): boolean {
    this.refresh();
    const device = this.devices.get(deviceId);
    if (!device || device.revokedAt !== undefined) return false;
    const next: TrustedDevice = { ...device, role };
    if (role !== "admin") delete next.adminTokenHash;
    this.save(next);
    return true;
  }

  touch(deviceId: string): void {
    this.refresh();
    const device = this.devices.get(deviceId);
    if (!device || device.revokedAt !== undefined) return;
    const now = Date.now();
    const last = this.lastSavedActivity.get(deviceId);
    // Keep exact activity in memory without rewriting the file for each audio chunk.
    if (last === undefined || now - last >= 30_000) this.save({ ...device, lastSeenAt: now });
    else device.lastSeenAt = now;
  }

  trustWithPairingCode(deviceId: string, providedCode: string, expectedCode: string): TrustedDevice | undefined {
    if (providedCode !== expectedCode) return undefined;
    return this.trust(deviceId);
  }

  isTrusted(deviceId: string): boolean {
    return this.devices.has(deviceId) && !this.isRevoked(deviceId);
  }

  hasRecords(): boolean {
    return this.devices.size > 0;
  }

  trustedCount(): number {
    let count = 0;
    for (const item of this.devices.values()) if (item.revokedAt === undefined) count += 1;
    return count;
  }

  list(): TrustedDevice[] {
    return [...this.devices.values()].map((item) => ({ ...item }));
  }
}

/**
 * Default whitelist focuses strictly on AI Agent desktop apps & coding terminals/IDEs.
 * Generic web browsers (Chrome / 豆包浏览器) are intentionally excluded by default.
 */
export const DEFAULT_APP_WHITELIST = [
  "Antigravity",
  "ChatGPT",
  "Gemini",
  "Doubao",
  "豆包",
  "WorkBuddy",
  "Terminal",
  "终端",
  "iTerm2",
  "Cursor",
  "Visual Studio Code",
  "Claude",
  "Codex",
  "Windows Terminal",
  "PowerShell",
  "Command Prompt",
] as const;

export const DEFAULT_ALLOWED_BUNDLE_IDS = [
  "com.google.antigravity",
  "com.openai.codex",
  "com.openai.chat",
  "com.google.GeminiMacOS",
  "com.bot.pc.doubao",
  "com.tencent.workbuddy.mac",
  "com.apple.Terminal",
  "com.googlecode.iterm2",
  "com.todesktop.230313mzl4w4u92",
  "com.microsoft.VSCode",
  "com.anthropic.claudefordesktop",
  "win:antigravity.exe",
  "win:codex.exe",
  "win:chatgpt.exe",
  "win:claude.exe",
  "win:cursor.exe",
  "win:code.exe",
  "win:doubao.exe",
  "win:workbuddy.exe",
  "win:gemini.exe",
  "win:windowsterminal.exe",
  "win:pwsh.exe",
  "win:powershell.exe",
  "win:cmd.exe",
] as const;

/** Raw terminal emulators (and any manually opted-in browsers) default to insert-only (autoSubmit=false). */
const DEFAULT_INSERT_ONLY_KEYS = new Set<string>([
  "Terminal",
  "终端",
  "iTerm2",
  "com.apple.Terminal",
  "com.googlecode.iterm2",
  "Windows Terminal",
  "PowerShell",
  "Command Prompt",
  "win:windowsterminal.exe",
  "win:pwsh.exe",
  "win:powershell.exe",
  "win:cmd.exe",
  "Google Chrome",
  "豆包浏览器",
  "com.google.Chrome",
]);

export class AppPolicy {
  private readonly allowedNames = new Set<string>(DEFAULT_APP_WHITELIST);
  private readonly allowedBundleIds = new Set<string>(DEFAULT_ALLOWED_BUNDLE_IDS);
  private readonly blocked = new Set<string>();
  private readonly submit = new Map<string, boolean>();

  isAllowed(appName: string, bundleId?: string): boolean {
    if (this.blocked.has(appName) || (bundleId && this.blocked.has(bundleId))) {
      return false;
    }
    // Windows display names are not an identity. Never fall back to them for an unknown image.
    if (bundleId && /^win:/i.test(bundleId)) return this.allowedBundleIds.has(bundleId);
    if (bundleId && this.allowedBundleIds.has(bundleId)) return true;
    return this.allowedNames.has(appName);
  }

  setAllowed(appNameOrBundleId: string, value: boolean): void {
    if (value) {
      this.blocked.delete(appNameOrBundleId);
      if (appNameOrBundleId.includes(".")) this.allowedBundleIds.add(appNameOrBundleId);
      else this.allowedNames.add(appNameOrBundleId);
    } else {
      this.blocked.add(appNameOrBundleId);
      this.allowedNames.delete(appNameOrBundleId);
      this.allowedBundleIds.delete(appNameOrBundleId);
    }
  }

  setAutoSubmit(appNameOrBundleId: string, value: boolean): void {
    this.submit.set(appNameOrBundleId, value);
  }

  autoSubmit(appName: string, bundleId?: string): boolean {
    if (bundleId && this.submit.has(bundleId)) return this.submit.get(bundleId)!;
    if (this.submit.has(appName)) return this.submit.get(appName)!;
    if (DEFAULT_INSERT_ONLY_KEYS.has(appName) || (bundleId && DEFAULT_INSERT_ONLY_KEYS.has(bundleId))) {
      return false;
    }
    return true;
  }
}
