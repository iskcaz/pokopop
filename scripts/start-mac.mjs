#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  createPairing, DesktopCore, ProcessDesktopInjector, createMacLocalAsr,
  renderPairingQr, startDesktopDaemon, startLanPairingServer, writePairingQrPng,
} from "../apps/desktop/dist/index.js";
import { deriveRoomToken } from "../packages/protocol/dist/index.js";
import { loadMacConfig, printHelperGuidance } from "./mac-config.mjs";

// Preserve the existing window for personal QR bookmarks. --lock and the live
// pairing lock take precedence, including when no phone has enrolled yet.
const PERSONAL_PAIRING_WINDOW_MS = 7 * 24 * 60 * 60_000;

async function loadSession({ configDir, pageBase, relayUrl, lanOnly }) {
  const path = join(configDir, "session.json");
  if (!process.argv.includes("--rotate") && existsSync(path)) {
    // Do not silently overwrite an unreadable session or print JSON parse errors.
    const saved = JSON.parse(readFileSync(path, "utf8"));
    const { roomId, secretKey, roomToken, pairingCode, createdAt } = saved;
    if (typeof roomId !== "string" || !roomId || typeof secretKey !== "string" ||
        Buffer.from(secretKey, "base64").length !== 32 || await deriveRoomToken(roomId, secretKey) !== roomToken) {
      throw new Error("Invalid session");
    }
    const session = { roomId, secretKey, roomToken, pairingCode, createdAt, expiresAt: Date.now() + PERSONAL_PAIRING_WINDOW_MS };
    if (lanOnly) return session;
    const url = new URL(pageBase);
    url.hash = new URLSearchParams({ room: roomId, key: secretKey, relay: relayUrl }).toString();
    return { ...session, url: url.href, qr: await renderPairingQr(url.href) };
  }

  const pairing = await createPairing(pageBase, relayUrl, PERSONAL_PAIRING_WINDOW_MS);
  const { roomId, secretKey, roomToken, pairingCode, createdAt } = pairing;
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify({ roomId, secretKey, roomToken, pairingCode, createdAt }) + "\n",
    { mode: 0o600, flag: "wx" });
  renameSync(tmp, path);
  return pairing;
}

async function main() {
  const config = loadMacConfig();
  const { configDir, trustStorePath, helperBin, pageBase, relayUrl, lanOnly } = config;
  const injector = new ProcessDesktopInjector(helperBin);
  printHelperGuidance(await injector.health());
  if (lanOnly) {
    console.log(process.argv.includes("--lan-only")
      ? "[PokoPop] 已指定 --lan-only，仅使用同 Wi-Fi 加密直连。"
      : "[PokoPop] 未配置公网中继，自动使用 --lan-only。可通过 VPAD_RELAY_URL 或 config.json 的 relayUrl 启用中继。");
  }

  const pairing = await loadSession(config);
  const localAsr = createMacLocalAsr();
  const core = new DesktopCore({
    hostId: createHash("sha256").update(pairing.roomId).digest("hex").slice(0, 12),
    hostName: process.env.VPAD_HOST_NAME || "PokoPop Mac",
    injector, trustStorePath, localAsr,
  });
  // Both transports attach to this core for presence, lock changes and revocation.
  core.setPairingLocked(process.argv.includes("--lock"));
  const { promise: stopped, resolve: stop } = Promise.withResolvers();
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) process.once(signal, stop);
  let lan, daemon;
  try {
    try {
      lan = await startLanPairingServer({
        core, credentials: pairing, snapshotIntervalMs: 2500,
        hostId: core.hostId, hostName: core.hostName,
        pairing: {
          roomId: pairing.roomId, secretKey: pairing.secretKey, hostId: core.hostId, relay: relayUrl, pageUrl: pageBase,
        },
        onApproveDevice: (id, meta) => core.trust.trust(id, meta),
      });
      console.log("[PokoPop] 同 Wi-Fi 加密直连已就绪。在手机上选择附近电脑，核对 6 位码后在 Mac 允许配对。");
    } catch {
      if (lanOnly) {
        console.error("[PokoPop] 局域网服务启动失败，请检查本机网络和监听权限。");
        process.exitCode = 1;
        return;
      }
      console.warn("[PokoPop] 局域网服务启动失败，将使用公网中继。");
    }

    if (!lanOnly) {
      daemon = startDesktopDaemon({
        core, pairing, relayUrl, snapshotIntervalMs: 2500,
        onStatus(event) {
          if (event === "joined") console.log("[PokoPop] 已连接加密中继。");
          if (event === "closed") console.warn("[PokoPop] 中继断开，正在自动重连。");
          if (event === "replaced") {
            console.log("[PokoPop] 新电脑端实例已接管房间，本实例退出。");
            stop();
          }
        },
      });
      // A relay outage must not delay or tear down a working LAN server.
      void daemon.ready.catch(() => console.warn("[PokoPop] 中继尚未就绪，请检查 relayUrl 和网络连接。"));
      if (pairing.url && !core.isPairingLocked()) {
        const path = join(configDir, "pairing-qr.png");
        await writePairingQrPng(pairing.url, path);
        console.log(`[PokoPop] 私人配对二维码位于 ${path}，请勿分享。`);
        if (process.stdout.isTTY) console.log(pairing.qr);
      }
    }
    if (core.isPairingLocked()) console.log("[PokoPop] 已锁定新设备扫码配对。");
    console.log(localAsr.isAvailable()
      ? `[PokoPop] Mac 本地离线语音已就绪（${localAsr.engineName}）。`
      : "[PokoPop] 本地语音未就绪，可运行 pnpm setup:mac-asr 初始化。");
    console.log("按 Ctrl+C 停止。使用 --rotate 启动可更换房间密钥。");
    await stopped;
  } finally {
    await Promise.all([lan?.close(), daemon?.close()]);
    await localAsr.close();
  }
}

main().catch(() => {
  console.error("[PokoPop] 启动失败。请运行 pnpm run doctor 并检查本机配置、会话文件及其访问权限。");
  process.exitCode = 1;
});
