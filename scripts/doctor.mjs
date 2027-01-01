#!/usr/bin/env node
import { loadMacConfig, printHelperGuidance } from "./mac-config.mjs";

function fail(message) {
  console.error(message);
  process.exitCode = 1;
}

async function report(config, store, { ProcessDesktopInjector, createMacLocalAsr }) {
  const health = await new ProcessDesktopInjector(config.helperBin).health();
  const asr = createMacLocalAsr();
  const trusted = store.trustedCount();
  console.log("PokoPop 电脑端自检");
  console.log(`Mac 辅助程序  ${health.helperReady ? "已编译，可运行" : "未编译或无法运行"}`);
  console.log(`辅助功能权限  ${health.accessibilityGranted === null ? "未知" : health.accessibilityGranted ? "已授权" : "未授权"}`);
  printHelperGuidance(health);
  console.log(`本地离线语音  ${asr.isAvailable() ? asr.engineName + " 环境文件齐全" : "未就绪，可运行 pnpm setup:mac-asr"}`);
  console.log(`连接模式      ${config.lanOnly ? "仅局域网直连（--lan-only），不连接公网中继" : "局域网直连优先，已配置公网中继（未测试连接）"}`);
  console.log(`已配对设备    ${trusted} 台已信任，${store.list().length - trusted} 台已撤销`);
  await asr.close();
}

function listDevices(store) {
  console.log("ID\t名称\t角色\t端类型\t状态");
  for (const device of store.list()) {
    const fields = [
      device.deviceId, device.deviceName || "—", device.role ?? "member", device.clientType ?? "unknown",
      store.isTrusted(device.deviceId) ? "已信任" : "已撤销",
    ];
    // Device names come from peers. Do not let them inject terminal escapes or extra rows.
    console.log(fields.map((field) => field.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")).join("\t"));
  }
}

async function main() {
  const args = process.argv.slice(2);
  const [action, deviceId] = args;
  let config;
  try {
    config = loadMacConfig();
  } catch (error) {
    return fail(error.message);
  }
  const desktop = await import("../apps/desktop/dist/index.js");
  const store = new desktop.DeviceTrustStore(config.trustStorePath);
  if (!args.length || (args.length === 1 && action === "--lan-only")) return report(config, store, desktop);
  if (args.length === 1 && action === "--devices") return listDevices(store);
  if (args.length !== 2 || !deviceId || !["--revoke", "--promote"].includes(action)) {
    return fail("用法  pnpm run doctor [--devices | --revoke <deviceId> | --promote <deviceId>]");
  }
  if (!store.isTrusted(deviceId)) return fail("请指定一个已信任且未撤销的设备 ID。");
  if (action === "--revoke") {
    store.revoke(deviceId);
    console.log("已撤销设备信任。");
  } else if (store.setRole(deviceId, "admin")) {
    console.log("已将设备提升为管理员（admin）。");
  } else {
    fail("无法提升该设备，请检查设备信任状态。");
  }
}

main().catch((error) => fail(error.code === "ERR_MODULE_NOT_FOUND"
  ? "缺少桌面端编译产物或依赖，请先运行 pnpm install 和 pnpm build。"
  : "自检或设备管理失败，请检查设备信任表的格式与文件权限。"));
