import { execFile, spawn } from "node:child_process";
import {
  createCipheriv, createECDH, createHash, hkdfSync, randomBytes, randomUUID, timingSafeEqual,
} from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import type { DesktopCore } from "./index.js";
import { generateAdminToken, hashAdminToken, type DeviceMetadata } from "./pairing.js";
import type { TransportCredentials } from "./transport.js";
import { mountLanDirect } from "./lan-direct.js";
import { buildLanDiscoveryUri, getLanIpv4Addresses, startMdnsResponder } from "./mdns.js";

const LIFETIME_MS = 60_000;
const MAX_BODY_BYTES = 4096;

interface PairingPayload {
  hostId?: string;
  roomId: string;
  secretKey: string;
  relay: string;
  pageUrl: string;
  adminToken?: string;
}

interface PairingPrompt {
  requestId: string;
  deviceName: string;
  code: string;
  signal: AbortSignal;
}

type NativeClientType = "ios_app" | "android_app";

export interface LanPairingOptions {
  hostName: string;
  hostId: string;
  pairing: PairingPayload;
  onApproveDevice: (deviceId: string, meta: DeviceMetadata) => unknown;
  core?: DesktopCore;
  credentials?: TransportCredentials;
  snapshotIntervalMs?: number;
  onMobileCountChange?: (count: number) => void;
  onDeviceRevoked?: (deviceId: string) => void;
  promptUser?: (prompt: PairingPrompt) => Promise<boolean>;
  advertiseBonjour?: boolean;
}

export function deriveLanKeys(clientPub: Buffer, serverPub: Buffer, sharedSecret: Buffer) {
  const digest = createHash("sha256").update("pokedeck-lan-sas-v1")
    .update(clientPub).update(serverPub).update(sharedSecret).digest();
  const salt = createHash("sha256").update(clientPub).update(serverPub).digest();
  return {
    code: String(digest.readUInt32BE(0) % 1_000_000).padStart(6, "0"),
    wrapKey: Buffer.from(hkdfSync("sha256", sharedSecret, salt, "pokedeck-lan-wrap-v1", 32)),
  };
}

export function sealPairing(key: Buffer, requestId: string, payload: PairingPayload, iv: Buffer) {
  const { roomId, secretKey, relay, pageUrl, hostId, adminToken } = payload;
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(requestId));
  const body = {
    roomId, secretKey, relay, pageUrl,
    ...(hostId !== undefined ? { hostId } : {}),
    ...(adminToken !== undefined ? { adminToken } : {}),
  };
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(body)), cipher.final()]);
  return {
    iv: iv.toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
  };
}

// Seal before prompting so the pending request never retains the ECDH, wrapping, or admin keys.
function preparePairing(clientKey: string, pairing: PairingPayload) {
  const clientPub = Buffer.from(clientKey, "base64");
  if (clientPub.length !== 65 || clientPub[0] !== 4 || clientPub.toString("base64") !== clientKey) return;
  const server = createECDH("prime256v1");
  const serverPub = server.generateKeys();
  let secret: Buffer;
  try {
    secret = server.computeSecret(clientPub);
  } catch {
    return; // Also reject correctly sized points that aren't on P-256.
  }
  const { code, wrapKey } = deriveLanKeys(clientPub, serverPub, secret);
  secret.fill(0);
  const requestId = randomUUID();
  const adminToken = generateAdminToken();
  const adminTokenHash = hashAdminToken(adminToken);
  try {
    const sealed = sealPairing(wrapKey, requestId, { ...pairing, adminToken }, randomBytes(12));
    return { requestId, code, serverPublicKey: serverPub.toString("base64"), sealed, adminTokenHash };
  } finally {
    wrapKey.fill(0);
  }
}

function safeDeviceName(name: string) {
  const cleaned = name.normalize("NFC").replace(/[^\p{L}\p{N} ._()-]/gu, " ").replace(/ +/g, " ").trim();
  return Array.from(cleaned).slice(0, 32).join("").trim() || "未知设备";
}

// The device name is always data in argv, never AppleScript source.
const DIALOG = `on run argv
  using terms from application "/System/Library/ScriptingAdditions/StandardAdditions.osax"
    set dialogResult to display dialog (item 1 of argv) buttons {"拒绝", "允许"} default button "拒绝" cancel button "拒绝" with title "PokoPop" giving up after 60
    return button returned of dialogResult
  end using terms from
end run`;

function promptOnMac({ deviceName, code, signal }: PairingPrompt): Promise<boolean> {
  if (process.platform !== "darwin" || signal.aborted) return Promise.resolve(false);
  const message = `“${deviceName}” 请求配对 PokoPop\n\n请确认手机上的核对码为：${code.slice(0, 3)} ${code.slice(3)}\n允许后该设备可管理配对、撤销其他设备。若核对码不一致或未发起配对，请拒绝。`;
  return new Promise((resolve) => {
    execFile("/usr/bin/osascript", ["-e", DIALOG, message], { signal, timeout: LIFETIME_MS },
      (error, stdout) => resolve(!error && stdout.trim() === "允许"));
  });
}

function promptOnWindows({ requestId, deviceName, code, signal }: PairingPrompt): Promise<boolean> {
  if (process.platform !== "win32" || signal.aborted) return Promise.resolve(false);
  const helper = process.env.VPAD_HELPER_BIN
    || fileURLToPath(new URL("../win-helper/vpad-win-helper.exe", import.meta.url));
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
      resolve(value);
    };
    const child = spawn(helper, ["prompt-pairing"], {
      stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    let output = "";
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.once("error", () => finish(false));
    child.once("close", (codeValue) => {
      if (codeValue !== 0) return finish(false);
      try {
        const result = JSON.parse(output) as { ok?: unknown; accepted?: unknown };
        finish(result.ok === true && result.accepted === true);
      } catch {
        finish(false);
      }
    });
    const abort = () => {
      child.kill();
      finish(false);
    };
    const timer = setTimeout(abort, LIFETIME_MS).unref();
    child.stdin?.once("error", abort);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    child.stdin?.end(JSON.stringify({ requestId, deviceName, code }));
  });
}

function advertise(hostName: string, hostId: string, port: number, direct: boolean) {
  const child = spawn("/usr/bin/dns-sd", [
    "-R", hostName, "_pokedeck._tcp", "local", String(port), "ver=1", `hostId=${hostId.slice(0, 12)}`,
    ...(direct ? ["direct=1"] : []),
  ], { stdio: "ignore" });
  child.once("error", () => console.warn("[PokoPop] 无法启动 Bonjour 广播，仍可扫码配对。"));
  child.once("exit", () => {
    if (!child.killed) console.warn("[PokoPop] Bonjour 广播已停止，仍可扫码配对。");
  });
  // Also stop dns-sd on a synchronous process exit, when HTTP close callbacks cannot run.
  const stop = () => {
    process.off("exit", stop);
    if (child.exitCode === null && child.signalCode === null && !child.killed) child.kill();
  };
  process.once("exit", stop);
  return stop;
}

function reply(res: ServerResponse, status: number, object: object) {
  const body = JSON.stringify(object);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    Connection: "close",
  });
  res.end(body);
}

async function readBody(req: IncomingMessage, res: ServerResponse): Promise<Record<string, unknown> | undefined> {
  if (Number(req.headers["content-length"]) > MAX_BODY_BYTES) {
    reply(res, 413, { error: "TOO_LARGE" });
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      reply(res, 413, { error: "TOO_LARGE" });
      return;
    }
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (body && typeof body === "object" && !Array.isArray(body)) return body as Record<string, unknown>;
  } catch {
    // Malformed requests must never reach the desktop prompt.
  }
  reply(res, 400, { error: "BAD_REQUEST" });
}

type Outcome = { status: "pending" | "rejected" } | ({ status: "approved" } & ReturnType<typeof sealPairing>);

interface RequestState {
  token: Buffer;
  expiresAt: number;
  timer: NodeJS.Timeout;
  controller: AbortController;
  outcome: Outcome;
}

export function createLanPairingServer(options: LanPairingOptions) {
  const { hostName, hostId, promptUser = process.platform === "win32" ? promptOnWindows : promptOnMac } = options;
  const requests = new Map<string, RequestState>();
  const attempts = new Map<string, number[]>();
  let pendingId: string | undefined;

  function allowRequest(ip: string) {
    const now = Date.now();
    const times = (attempts.get(ip) ?? []).filter(time => time > now - 60_000);
    if (times.length >= 6) return false;
    times.push(now);
    attempts.set(ip, times);
    return true;
  }

  const cleanup = setInterval(() => {
    for (const [ip, times] of attempts) {
      if (times.at(-1)! <= Date.now() - 60_000) attempts.delete(ip);
    }
  }, 60_000).unref();

  function discard(id: string) {
    const request = requests.get(id);
    if (!request) return;
    requests.delete(id);
    if (pendingId === id) pendingId = undefined;
    clearTimeout(request.timer);
    request.controller.abort();
    request.token.fill(0);
  }

  function current(id: string) {
    const request = requests.get(id);
    // A sleeping Mac can resume with the expiry timer still queued.
    if (request && Date.now() >= request.expiresAt) {
      discard(id);
      return;
    }
    return request;
  }

  async function approve(
    id: string, deviceId: string, clientType: NativeClientType, prompt: Omit<PairingPrompt, "requestId">,
    sealed: ReturnType<typeof sealPairing>, adminTokenHash: string,
  ) {
    const request = current(id);
    if (!request) return;
    try {
      const allowed = await promptUser({ requestId: id, ...prompt });
      if (allowed === true && current(id) === request && !options.core?.isPairingLocked()) {
        const result = await options.onApproveDevice(deviceId, {
          role: "admin", clientType, deviceName: prompt.deviceName, adminTokenHash,
        });
        if (result !== false && current(id) === request && !options.core?.isPairingLocked()) request.outcome = { status: "approved", ...sealed };
      }
    } catch {
      // Fail closed on prompt failure, cancellation or failed trust persistence.
    } finally {
      if (request.outcome.status === "pending") request.outcome = { status: "rejected" };
      if (pendingId === id) pendingId = undefined;
    }
  }

  function status(id: unknown, token: unknown, cancel: boolean): Outcome | { status: "expired" } {
    if (typeof id !== "string" || typeof token !== "string" || !/^[0-9a-f]{64}$/.test(token)) return { status: "expired" };
    const request = current(id);
    if (!request || !timingSafeEqual(request.token, Buffer.from(token, "hex"))) return { status: "expired" };
    if (cancel) {
      discard(id);
      return { status: "expired" };
    }
    // Consume synchronously, before any socket writes or subsequent poll can observe approval.
    if (request.outcome.status === "approved") discard(id);
    return request.outcome;
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const { pathname, searchParams } = new URL(req.url ?? "/", "http://localhost");
    if (req.method === "GET" && pathname === "/pair/info") {
      return reply(res, 200, { ok: true, hostName, hostId, version: 1 });
    }
    if (req.method === "GET" && pathname === "/pair/status") {
      return reply(res, 200, status(searchParams.get("id"), searchParams.get("token"), false));
    }
    if (req.method !== "POST" || (pathname !== "/pair/request" && pathname !== "/pair/cancel")) {
      return reply(res, 404, { error: "NOT_FOUND" });
    }
    // The native app sends direct requests. A webpage must not trigger local approval dialogs.
    if (req.headers.origin) return reply(res, 403, { error: "FORBIDDEN" });
    if (pathname === "/pair/request" && !allowRequest(req.socket.remoteAddress ?? "")) {
      return reply(res, 429, { error: "RATE_LIMITED" });
    }
    const body = await readBody(req, res);
    if (!body || res.destroyed) return;
    if (pathname === "/pair/cancel") return reply(res, 200, status(body.id, body.pollToken, true));
    if (options.core?.isPairingLocked()) return reply(res, 403, { error: "PAIRING_LOCKED" });
    const { deviceId, deviceName, clientPublicKey } = body;
    const clientType = body.clientType === undefined ? "ios_app" : body.clientType;
    if (typeof deviceId !== "string" || !/^[A-Za-z0-9._:-]{1,128}$/.test(deviceId)
      || typeof deviceName !== "string" || typeof clientPublicKey !== "string"
      || (clientType !== "ios_app" && clientType !== "android_app")) {
      return reply(res, 400, { error: "BAD_REQUEST" });
    }
    if (pendingId && current(pendingId)) return reply(res, 409, { error: "BUSY" });
    const pairing = preparePairing(clientPublicKey, options.pairing);
    if (!pairing) return reply(res, 400, { error: "INVALID_KEY" });
    const { requestId, serverPublicKey, code, sealed, adminTokenHash } = pairing;
    const token = randomBytes(32);
    const controller = new AbortController();
    requests.set(requestId, {
      token, controller, outcome: { status: "pending" }, expiresAt: Date.now() + LIFETIME_MS,
      timer: setTimeout(() => discard(requestId), LIFETIME_MS).unref(),
    });
    pendingId = requestId;
    reply(res, 200, { requestId, pollToken: token.toString("hex"), hostName, serverPublicKey, expiresInMs: LIFETIME_MS });
    void approve(requestId, deviceId, clientType, { deviceName: safeDeviceName(deviceName), code, signal: controller.signal }, sealed, adminTokenHash);
  }

  const server = createServer({ requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) reply(res, 400, { error: "BAD_REQUEST" });
      else res.destroy();
    });
  });
  const direct = options.core && options.credentials
    ? mountLanDirect(server, options.core, options.credentials, options)
    : undefined;
  let stopAdvertisement: (() => void) | undefined;
  server.once("listening", () => {
    const address = server.address();
    if (options.advertiseBonjour !== false && address && typeof address === "object") {
      if (process.platform === "darwin") {
        stopAdvertisement = advertise(hostName, hostId, address.port, Boolean(direct));
      } else {
        stopAdvertisement = startMdnsResponder({ hostName, hostId, port: address.port, direct: Boolean(direct) }).close;
      }
      if (stopAdvertisement) server.once("close", stopAdvertisement);
    }
  });
  server.once("close", () => {
    clearInterval(cleanup);
    attempts.clear();
    for (const id of requests.keys()) discard(id);
  });
  return Object.assign(server, { direct });
}

export async function startLanPairingServer(options: LanPairingOptions) {
  const server = createLanPairingServer(options);
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "0.0.0.0", () => {
      server.off("error", reject);
      resolve();
    });
  }).catch((error) => {
    server.close();
    throw error;
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing LAN pairing address");
  return {
    port: address.port,
    // A tray process can outlive Wi-Fi changes and sleep/resume.
    get lanIps() { return getLanIpv4Addresses(); },
    getLanDiscoveryUri: (ip = getLanIpv4Addresses()[0]) => ip
      ? buildLanDiscoveryUri({ ip, port: address.port, hostId: options.hostId, hostName: options.hostName })
      : undefined,
    disconnectDevice: (deviceId: string) => server.direct?.disconnectDevice(deviceId),
    getMobileCount: () => server.direct?.getMobileCount() ?? 0,
    pushSnapshot: (force = true) => server.direct?.pushSnapshot(force) ?? Promise.resolve(),
    close: () => new Promise<void>((resolve) => {
      server.direct?.close();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
