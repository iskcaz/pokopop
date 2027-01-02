#!/usr/bin/env node
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  createPairing, DesktopCore, ProcessDesktopInjector, createMacLocalAsr,
  startDesktopDaemon, startLanPairingServer,
} from "../apps/desktop/dist/index.js";
import { deriveRoomToken } from "../packages/protocol/dist/index.js";
import { loadDesktopConfig, sanitizeIpcState, savePairingLock, saveRelayConfig, writePrivateJson } from "./desktop-config.mjs";

const PERSONAL_PAIRING_WINDOW_MS = 7 * 24 * 60 * 60_000;

function sessionQrUrl(config, pairing) {
  const url = new URL(config.pageBase);
  url.hash = new URLSearchParams({ room: pairing.roomId, key: pairing.secretKey, relay: config.relayUrl }).toString();
  return url.href;
}

async function loadSession(config) {
  const path = join(config.configDir, "session.json");
  if (!config.rotate && existsSync(path)) {
    const { roomId, secretKey, roomToken, pairingCode, createdAt } = JSON.parse(readFileSync(path, "utf8"));
    if (typeof roomId !== "string" || !roomId || typeof secretKey !== "string" ||
        Buffer.from(secretKey, "base64").length !== 32 || await deriveRoomToken(roomId, secretKey) !== roomToken) {
      throw new Error("Invalid session");
    }
    return { roomId, secretKey, roomToken, pairingCode, createdAt, expiresAt: Date.now() + PERSONAL_PAIRING_WINDOW_MS };
  }
  const { roomId, secretKey, roomToken, pairingCode, createdAt, expiresAt } =
    await createPairing(config.pageBase, config.relayUrl, PERSONAL_PAIRING_WINDOW_MS);
  // This is the private credential store. Never persist a QR, log the URL or unlink a working session first.
  writePrivateJson(path, { roomId, secretKey, roomToken, pairingCode, createdAt });
  return { roomId, secretKey, roomToken, pairingCode, createdAt, expiresAt };
}

function pairingPrompts(send) {
  let pending;
  function ask({ requestId, deviceName, code, signal }) {
    if (signal.aborted || pending) return Promise.resolve(false);
    return new Promise(resolve => {
      const abort = () => finish(false);
      const timer = setTimeout(abort, 60_000).unref();
      function finish(allow) {
        if (pending?.requestId !== requestId) return;
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        pending = undefined;
        if (!allow) send({ type: "pairing_cancelled", requestId });
        resolve(allow);
      }
      pending = { requestId, finish };
      signal.addEventListener("abort", abort, { once: true });
      send({ type: "pairing_prompt", requestId, deviceName, code, expiresInMs: 60_000 });
    });
  }
  return {
    ask, cancel: () => pending?.finish(false),
    reply: (id, allow) => { if (pending && id === pending.requestId) pending.finish(allow === true); },
  };
}

/**
 * @param {ReturnType<typeof loadDesktopConfig>} config
 * @param {NodeJS.ReadableStream} [input]
 * @param {NodeJS.WritableStream} [output]
 */
export async function runDesktop(config, input = process.stdin, output = process.stdout) {
  const pairing = await loadSession(config);
  const ipc = config.ipcStdio;
  const send = message => { if (ipc && output.writable) output.write(JSON.stringify(message) + "\n"); };
  const prompts = pairingPrompts(send);
  const localAsr = config.platform === "darwin" ? createMacLocalAsr() : undefined;
  const stop = Promise.withResolvers();
  let lan, daemon, lines, refresh, lastState, lastLanIp = null;
  let stopping = false;
  function shutdown() {
    stopping = true;
    prompts.cancel();
    stop.resolve();
  }
  const core = new DesktopCore({
    hostId: createHash("sha256").update(pairing.roomId).digest("hex").slice(0, 12),
    hostName: process.env.VPAD_HOST_NAME || (config.platform === "win32" ? "PokoPop Windows" : "PokoPop Mac"),
    injector: new ProcessDesktopInjector(config.helperBin), trustStorePath: config.trustStorePath, localAsr,
    onPairingLockChange(locked) {
      if (!lan) return; // Initial value, including a one-off --lock.
      savePairingLock(config.configDir, locked);
      if (locked) prompts.cancel();
      queueMicrotask(publish);
    },
  });
  core.setPairingLocked(config.lock);
  function publish() {
    if (!ipc || !lan || stopping) return;
    const lanIps = lan.lanIps;
    const state = sanitizeIpcState({
      hostName: core.hostName, hostId: core.hostId, port: lan.port, lanIps,
      relayConfigured: !config.lanOnly, devices: core.trust.list(),
      capabilities: {
        ...core.connectionCapabilities(), relayConnected: daemon?.isConnected() ?? false,
        relayPairingAvailable: daemon?.canEnroll() ?? false,
      },
    });
    const json = JSON.stringify(state);
    if (lastState !== json) send(state);
    if (lastLanIp !== lanIps[0]) {
      qr("lan", lanIps[0] ?? "");
      lastLanIp = lanIps[0];
    }
    lastState = json;
  }
  function qr(mode, ip) {
    const data = mode === "lan" ? lan.getLanDiscoveryUri(ip)
      : daemon?.canEnroll() && !core.isPairingLocked() ? sessionQrUrl(config, pairing) : "";
    send({ type: "qr_data", mode, data: data ?? "" });
  }
  async function command(line) {
    if (stopping) return;
    if (Buffer.byteLength(line) > 16 * 1024) return send({ type: "command_error" });
    let m;
    try { m = JSON.parse(line.replace(/^\uFEFF/, "")); } catch { return; }
    if (!m || typeof m.type !== "string") return;
    try {
      switch (m.type) {
        case "pairing_reply":
          prompts.reply(m.requestId, m.allow);
          break;
        case "revoke_device":
          if (typeof m.deviceId !== "string" || !core.trust.isTrusted(m.deviceId)) return;
          core.trust.revoke(m.deviceId);
          lan.disconnectDevice(m.deviceId);
          daemon?.disconnectDevice(m.deviceId);
          publish();
          break;
        case "set_pairing_lock":
          if (typeof m.locked !== "boolean") return;
          core.setPairingLocked(m.locked);
          publish();
          break;
        case "set_config":
          saveRelayConfig(config.configDir, m);
          send({ type: "config_saved" });
          shutdown();
          break;
        case "rotate_session":
          await loadSession({ ...config, rotate: true });
          send({ type: "session_rotated" });
          shutdown();
          break;
        case "get_qr":
          if (m.mode === "relay") qr("relay");
          else if (m.mode === undefined || m.mode === "lan") qr("lan");
          break;
        case "shutdown":
          shutdown();
          break;
      }
    } catch {
      send({ type: m.type === "set_config" ? "config_error" : "command_error" });
      lastState = undefined;
      publish();
    }
  }

  const signals = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const signal of signals) process.once(signal, shutdown);
  try {
    lan = await startLanPairingServer({
      core, credentials: pairing, hostId: core.hostId, hostName: core.hostName,
      pairing: { roomId: pairing.roomId, secretKey: pairing.secretKey, hostId: core.hostId, relay: config.relayUrl, pageUrl: config.pageBase },
      onApproveDevice: (id, meta) => {
        if (stopping || core.isPairingLocked()) return false;
        core.trust.trust(id, meta);
        publish();
      },
      promptUser: ipc ? prompts.ask : undefined, advertiseBonjour: config.advertiseBonjour,
      snapshotIntervalMs: 2500, onMobileCountChange: publish,
    });
    if (!config.lanOnly) {
      daemon = startDesktopDaemon({ core, pairing, relayUrl: config.relayUrl, snapshotIntervalMs: 2500,
        onStatus: publish, onMobileCountChange: publish });
      void daemon.ready.catch(() => undefined);
    }
    if (ipc) {
      input.once("error", shutdown);
      output.once("error", shutdown);
      // Serialise rotations and config writes. Parent death also closes the pipe.
      let queue = Promise.resolve();
      lines = createInterface({ input, crlfDelay: Infinity });
      lines.on("line", line => { queue = queue.then(() => command(line)).catch(shutdown); });
      lines.once("error", shutdown);
      lines.once("close", () => void queue.finally(shutdown));
      publish();
      refresh = setInterval(publish, 1500).unref();
    } else {
      console.log("[PokoPop] 桌面服务已启动。按 Ctrl+C 停止。");
    }
    await stop.promise;
  } finally {
    shutdown();
    clearInterval(refresh);
    lines?.close();
    for (const signal of signals) process.off(signal, shutdown);
    await Promise.all([lan?.close(), daemon?.close(), localAsr?.close?.()]);
    input.off("error", shutdown);
    output.off("error", shutdown);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { await runDesktop(loadDesktopConfig()); }
  catch {
    console.error("[PokoPop] 启动失败，请检查配置与构建产物。");
    process.exitCode = 1;
  }
}
