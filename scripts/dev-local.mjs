#!/usr/bin/env node
/**
 * Local all-in-one dev launcher for real Mac + Phone pairing tests over same Wi-Fi:
 * - Starts local encrypted WSS/WS relay
 * - Serves built apps/mobile-web static bundle on LAN HTTP port (or custom --page-base)
 * - Starts DesktopCore + ProcessDesktopInjector (compiled Swift vpad-mac-helper)
 * - Prints the short code and hides the full QR/link unless explicitly requested
 */
import { createServer } from "node:http";
import { homedir, networkInterfaces } from "node:os";
import { readFile } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { createRelayServer } from "../apps/relay/dist/index.js";
import {
  createPairing,
  DesktopCore,
  ProcessDesktopInjector,
  startDesktopDaemon,
} from "../apps/desktop/dist/index.js";

function detectLanIp() {
  const nets = networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const net of entries ?? []) {
      if (net.family === "IPv4" && !net.internal) return net.address;
    }
  }
  return "127.0.0.1";
}

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

const hostIp = process.env.VPAD_HOST || detectLanIp();
const relayPort = Number(process.env.VPAD_RELAY_PORT || 8787);
const webPort = Number(process.env.VPAD_WEB_PORT || 4173);
const distDir = resolve(import.meta.dirname, "../apps/mobile-web/dist");

const relay = createRelayServer({ host: "0.0.0.0", port: relayPort });
await new Promise((r) => relay.server.once("listening", r));

const webServer = createServer(async (req, res) => {
  const reqPath = (req.url || "/").split("?")[0];
  const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
  const filePath = resolve(distDir, rel);
  if (!filePath.startsWith(distDir)) {
    res.writeHead(403);
    res.end();
    return;
  }
  try {
    const data = await readFile(filePath);
    res.writeHead(200, { "content-type": MIME[extname(filePath)] ?? "application/octet-stream" });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end("Not Found (run `pnpm build` first)");
  }
});
await new Promise((r) => webServer.listen(webPort, "0.0.0.0", r));

const pageBase = process.env.VPAD_PAGE_BASE || `http://${hostIp}:${webPort}/`;
const relayPublicUrl = process.env.VPAD_RELAY_URL || `ws://${hostIp}:${relayPort}`;
const pairingRaw = await createPairing(pageBase, relayPublicUrl);

const helperBin = resolve(import.meta.dirname, "../apps/desktop/mac-helper/vpad-mac-helper");
const trustStorePath = process.env.VPAD_TRUST_STORE || join(homedir(), ".config/vpad/trusted-devices.json");
const core = new DesktopCore({
  hostName: process.env.VPAD_HOST_NAME || "PokoPop Mac",
  injector: new ProcessDesktopInjector(helperBin),
  trustStorePath,
});

const daemon = startDesktopDaemon({
  core,
  pairing: pairingRaw,
  relayUrl: `ws://127.0.0.1:${relayPort}`,
});
await daemon.ready;

console.log("\n=== PokoPop 本地联调服务已启动 ===");
console.log(`Web 页面: ${pageBase}`);
console.log(`WS  中继: ${relayPublicUrl}`);
console.log(`配对短码: ${pairingRaw.pairingCode}（新设备配对窗口 5 分钟内有效）`);
if (process.env.VPAD_PRINT_PAIRING_URL === "1") {
  console.log(`扫码链接: ${pairingRaw.url}\n`);
  console.log(pairingRaw.qr);
} else {
  console.log("扫码链接：已隐藏（如需在本地调试终端显示，请设置 VPAD_PRINT_PAIRING_URL=1）。");
}
console.log("提示：浏览器端到端加密（Web Crypto API）仅在 https:// 或 http://localhost 下可用；手机跨设备实测请配合 HTTPS 隧道（如 Tailscale Serve 或 Cloudflare Tunnel）。");
console.log("安全提示：终端（Terminal / iTerm2）默认仅填入不自动回车；AI 聊天客户端默认直接回车，可在手机端底部按钮随时切换。");
console.log("按 Ctrl+C 停止服务。");

process.on("SIGINT", async () => {
  await daemon.close();
  await relay.close();
  webServer.close();
  process.exit(0);
});
