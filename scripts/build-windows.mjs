// pnpm build:windows --node-exe <node.exe> --shasums <SHASUMS256.txt> [--iscc <ISCC.exe> | --portable-only]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { stageWindowsApp } from "./windows-package-layout.mjs";

const root = resolve(import.meta.dirname, "..");
const releaseRoot = join(root, "dist-release", "windows");
const folder = "PokoPop-win-x64-portable";
const portable = join(releaseRoot, folder);
const run = (command, args, cwd = root) => execFileSync(command, args, { cwd, stdio: "inherit" });

function pnpm(args) {
  // pnpm may be a JS entry point or the native launcher. execFile cannot run
  // a Windows .cmd shim directly. Only fixed arguments reach the cmd fallback.
  const cli = process.env.npm_execpath;
  if (cli && /\.[cm]?js$/i.test(cli)) run(process.execPath, [cli, ...args]);
  else if (cli && !/\.(cmd|bat)$/i.test(cli)) run(cli, args);
  else if (process.platform === "win32") run("cmd.exe", ["/d", "/c", "pnpm.cmd", ...args]);
  else run("pnpm", args);
}

// Match the official standalone executable, never the archive or another architecture.
// Check VS_FIXEDFILEINFO without executing a Windows binary on the build host.
export function verifyNodeRuntime(bytes, sums) {
  const lines = sums.split(/\r?\n/).filter(line => /\s\*?win-x64\/node\.exe$/.test(line));
  const expected = lines.length === 1 && /^([a-f\d]{64})\s+\*?win-x64\/node\.exe$/i.exec(lines[0])?.[1];
  if (!expected || createHash("sha256").update(bytes).digest("hex") !== expected.toLowerCase()) {
    throw new Error("SHASUMS256.txt 与 win-x64/node.exe 不匹配");
  }
  const pe = bytes.length >= 64 && bytes.readUInt32LE(60);
  if (!pe || bytes.readUInt16LE(0) !== 0x5a4d || pe + 26 > bytes.length ||
      bytes.readUInt32LE(pe) !== 0x4550 || bytes.readUInt16LE(pe + 4) !== 0x8664 ||
      bytes.readUInt16LE(pe + 24) !== 0x20b) throw new Error("node.exe 需要 Windows x64 PE32+");
  const key = Buffer.from("VS_VERSION_INFO\0", "utf16le");
  const offset = bytes.indexOf(key);
  const info = Math.ceil((offset + key.length) / 4) * 4;
  if (offset < 0 || info + 52 > bytes.length || bytes.readUInt32LE(info) !== 0xfeef04bd ||
      bytes.readUInt16LE(info + 10) !== 24) throw new Error("node.exe 需要 Node 24");
  return [24, bytes.readUInt16LE(info + 8), bytes.readUInt16LE(info + 14)].join(".");
}

// Reuse pngjs from the existing qrcode runtime. 192 divides all icon sizes,
// so each pixel is the average of one square in the source image.
export function makeIco(png) {
  const fromQr = createRequire(realpathSync(join(root, "apps/desktop/node_modules/qrcode/package.json")));
  const { PNG } = fromQr("pngjs");
  const src = PNG.sync.read(png);
  if (src.width !== 192 || src.height !== 192) throw new Error("icon-192.png 尺寸不正确");
  const sizes = [16, 32, 48, 64, 96, 192];
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  const entries = sizes.map((size, index) => {
    const image = new PNG({ width: size, height: size });
    const scale = src.width / size;
    for (let y = 0; y < size; ++y) for (let x = 0; x < size; ++x) {
      const rgba = [0, 0, 0, 0];
      for (let dy = 0; dy < scale; ++dy) for (let dx = 0; dx < scale; ++dx) {
        const p = ((y * scale + dy) * src.width + x * scale + dx) * 4;
        for (let c = 0; c < 4; ++c) rgba[c] += src.data[p + c];
      }
      for (let c = 0; c < 4; ++c) image.data[(y * size + x) * 4 + c] = Math.round(rgba[c] / (scale * scale));
    }
    const payload = PNG.sync.write(image);
    const start = 6 + index * 16;
    header[start] = header[start + 1] = size;
    header.writeUInt16LE(1, start + 4);
    header.writeUInt16LE(32, start + 6);
    header.writeUInt32LE(payload.length, start + 8);
    header.writeUInt32LE(offset, start + 12);
    offset += payload.length;
    return payload;
  });
  return Buffer.concat([header, ...entries]);
}

function requireArtifact(path) {
  const file = statSync(path, { throwIfNoEntry: false });
  if (!file?.isFile() || !file.size) throw new Error(`缺少构建产物 ${path}`);
}

function buildNative(project, name, icon) {
  const output = join(releaseRoot, "native", project);
  const csproj = join(root, "apps", "desktop", project, name + ".csproj");
  rmSync(output, { recursive: true, force: true });
  run("dotnet", ["build", csproj, "-c", "Release", "-p:Platform=x64", "-o", output,
    ...(icon ? ["-p:ApplicationIcon=" + icon] : [])]);
  const exe = join(output, name + ".exe");
  requireArtifact(exe);
  copyFileSync(exe, join(portable, name + ".exe"));
  if (existsSync(exe + ".config")) copyFileSync(exe + ".config", join(portable, name + ".exe.config"));
}

function main() {
  const { values } = parseArgs({ options: {
    "node-exe": { type: "string" }, shasums: { type: "string" },
    iscc: { type: "string" }, "portable-only": { type: "boolean" },
  } });
  const node = values["node-exe"] || process.env.VPAD_NODE_EXE;
  const sums = values.shasums || process.env.VPAD_NODE_SHASUMS;
  if (!node || !sums) throw new Error("请提供 Node 24 的 --node-exe 和同一官方版本的 --shasums SHASUMS256.txt");
  const bytes = readFileSync(node);
  const version = verifyNodeRuntime(bytes, readFileSync(sums, "utf8"));
  console.log(`已核验 Node ${version} win-x64/node.exe`);
  pnpm(["--filter", "@vpad/protocol", "--filter", "@vpad/relay", "build"]);
  pnpm(["--filter", "@vpad/desktop", "exec", "tsc", "-p", "tsconfig.json"]);

  rmSync(portable, { recursive: true, force: true });
  mkdirSync(portable, { recursive: true });
  writeFileSync(join(portable, "node.exe"), bytes);
  const icon = join(portable, "pokopop.ico");
  writeFileSync(icon, makeIco(readFileSync(join(root, "apps/mobile-web/public/icon-192.png"))));
  for (const file of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) copyFileSync(join(root, file), join(portable, file));
  buildNative("win-helper", "vpad-win-helper");
  buildNative("win-app", "PokoPop", icon);
  if (process.platform === "win32") {
    const result = execFileSync(join(portable, "vpad-win-helper.exe"), ["self-test-matcher"],
      { encoding: "utf8", windowsHide: true, timeout: 15_000 });
    if (JSON.parse(result).ok !== true) throw new Error("Windows 辅助程序自检未通过");
  }
  const app = join(portable, "app");
  stageWindowsApp(root, app);
  run(process.execPath, ["--check", "scripts/start-desktop.mjs"], app);
  run(process.execPath, ["--input-type=module", "-e",
    'import { runDesktop } from "./scripts/start-desktop.mjs"; if (typeof runDesktop !== "function") process.exitCode = 1;'], app);

  const zip = folder + ".zip";
  rmSync(join(releaseRoot, zip), { force: true });
  if (process.platform === "win32") {
    run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      `Compress-Archive -LiteralPath '${folder}' -DestinationPath '${zip}' -ErrorAction Stop`], releaseRoot);
  } else run("zip", ["-qr", zip, folder], releaseRoot);
  requireArtifact(join(releaseRoot, zip));
  console.log(`已生成便携包 ${join(releaseRoot, zip)}`);
  if (values["portable-only"]) return;

  const setup = join(releaseRoot, "PokoPop-Setup-x64.exe");
  rmSync(setup, { force: true });
  const appVersion = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  run(values.iscc || process.env.ISCC_EXE || "ISCC.exe", [`/DMyAppVersion=${appVersion}`,
    join(root, "apps", "desktop", "win-installer", "PokoPop.iss")]);
  requireArtifact(setup);
  console.log(`已生成安装程序 ${setup}`);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { main(); }
  catch (error) { console.error(`Windows 构建失败，${error.message}`); process.exitCode = 1; }
}
