#!/usr/bin/env node
/**
 * Install the offline Mac speech-recognition runtime and SenseVoiceSmall int8 model.
 * This script uses Node and system Python tooling only. It does not add workspace dependencies.
 */
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

const archiveName = "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2";
const configDir = join(homedir(), ".config", "vpad");
const venvDir = join(configDir, "asr-venv");
const venvPython = join(venvDir, "bin", "python");
const modelDir = process.env.VPAD_ASR_MODEL_DIR || join(configDir, "models", "sense-voice-int8");
const modelPath = join(modelDir, "model.int8.onnx");
const tokensPath = join(modelDir, "tokens.txt");

// Fingerprints for the SenseVoiceSmall int8 files tested on the reference Mac.
export const SENSEVOICE_SHA256 = Object.freeze({
  "model.int8.onnx": "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51",
  "tokens.txt": "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc",
});

export async function sha256File(path) {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

export async function verifyModelHashes(modelFile, tokensFile, { skip = false, expected = SENSEVOICE_SHA256 } = {}) {
  if (skip) return { skipped: true };
  const actualModel = await sha256File(modelFile);
  const actualTokens = await sha256File(tokensFile);
  const expectedModel = expected["model.int8.onnx"];
  const expectedTokens = expected["tokens.txt"];
  if (actualModel !== expectedModel || actualTokens !== expectedTokens) {
    const details = [
      actualModel === expectedModel ? null : `model.int8.onnx 期望 ${expectedModel}，实际 ${actualModel}`,
      actualTokens === expectedTokens ? null : `tokens.txt 期望 ${expectedTokens}，实际 ${actualTokens}`,
    ].filter(Boolean).join("；");
    throw new Error(`SenseVoiceSmall int8 模型 SHA-256 校验失败：${details}`);
  }
  return { skipped: false, model: actualModel, tokens: actualTokens };
}

function shouldSkipSha256() {
  return process.env.VPAD_ASR_SKIP_SHA256 === "1";
}

const modelUrls = [
  process.env.VPAD_ASR_MODEL_URL,
  `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${archiveName}`,
  `https://www.modelscope.cn/models/k2-fsa/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17/resolve/master/${archiveName}`,
  `https://modelscope.cn/models/k2-fsa/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17/resolve/master/${archiveName}`,
].filter(Boolean);

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: "inherit", ...options });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with ${signal ? `signal ${signal}` : `code ${code}`}`));
    });
  });
}

async function isExecutable(path) {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findOnPath(command) {
  for (const directory of (process.env.PATH || "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, command);
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

async function isNonemptyFile(path) {
  try {
    const info = await stat(path);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

async function ensurePythonEnvironment() {
  if (!(await isExecutable(venvPython))) {
    const localUv = join(homedir(), ".local", "bin", "uv");
    const uv = (await isExecutable(localUv)) ? localUv : await findOnPath("uv");
    if (uv) {
      console.log("[setup:mac-asr] 使用 uv 创建 Python 虚拟环境…");
      await run(uv, ["venv", venvDir]);
    } else {
      const python3 = await findOnPath("python3");
      if (!python3) throw new Error("未找到 ~/.local/bin/uv、PATH 中的 uv 或 python3，无法创建 ASR 环境。");
      console.log("[setup:mac-asr] 使用 python3 创建 Python 虚拟环境…");
      await run(python3, ["-m", "venv", venvDir]);
    }
  }

  if (!(await isExecutable(venvPython))) {
    throw new Error(`虚拟环境创建失败，找不到可执行文件 ${venvPython}`);
  }

  let installed = false;
  try {
    await run(venvPython, ["-c", "import sherpa_onnx"]);
    installed = true;
  } catch {
    // Continue with installation when the existing venv is incomplete.
  }
  if (installed) {
    console.log("[setup:mac-asr] sherpa_onnx 已安装，跳过依赖安装。");
    return;
  }

  const uv = (await isExecutable(join(homedir(), ".local", "bin", "uv")))
    ? join(homedir(), ".local", "bin", "uv")
    : await findOnPath("uv");
  if (uv) {
    console.log("[setup:mac-asr] 安装 sherpa-onnx…");
    await run(uv, ["pip", "install", "--python", venvPython, "sherpa-onnx"]);
  } else {
    console.log("[setup:mac-asr] 安装 sherpa-onnx…");
    await run(venvPython, ["-m", "pip", "install", "sherpa-onnx"]);
  }
  await run(venvPython, ["-c", "import sherpa_onnx"]);
}

async function downloadArchive(destination) {
  const failures = [];
  for (const url of [...new Set(modelUrls)]) {
    if (!url) continue;
    try {
      console.log(`[setup:mac-asr] 下载模型归档：${new URL(url).host}`);
      const response = await fetch(url, { signal: AbortSignal.timeout(20 * 60_000) });
      if (!response.ok || !response.body) {
        throw new Error(`HTTP ${response.status}`);
      }
      await pipeline(Readable.fromWeb(response.body), (await import("node:fs")).createWriteStream(destination));
      if (!(await isNonemptyFile(destination))) throw new Error("下载结果为空");
      // Some mirrors return an HTML error page with HTTP 200. Validate the archive before
      // treating this source as successful so the next mirror can be attempted.
      await run("tar", ["-tjf", destination], { stdio: ["ignore", "ignore", "ignore"] });
      return;
    } catch (error) {
      failures.push(`${new URL(url).host}: ${error instanceof Error ? error.message : String(error)}`);
      await rm(destination, { force: true });
    }
  }
  throw new Error(`GitHub Release 与 ModelScope 镜像均下载失败。\n${failures.join("\n")}`);
}

async function findModelFolder(root) {
  const entries = await readdir(root, { withFileTypes: true });
  const names = new Set(entries.filter((entry) => entry.isFile()).map((entry) => entry.name));
  if (names.has("model.int8.onnx") && names.has("tokens.txt")) return root;
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const nested = await findModelFolder(join(root, entry.name));
    if (nested) return nested;
  }
  return undefined;
}

async function installModelIfMissing() {
  const skipSha256 = shouldSkipSha256();
  if (skipSha256) console.warn("[setup:mac-asr] VPAD_ASR_SKIP_SHA256=1，跳过 SenseVoiceSmall 文件指纹校验。");
  if ((await isNonemptyFile(modelPath)) && (await isNonemptyFile(tokensPath))) {
    try {
      await verifyModelHashes(modelPath, tokensPath, { skip: skipSha256 });
    } catch (error) {
      await rm(modelPath, { force: true });
      await rm(tokensPath, { force: true });
      throw error;
    }
    console.log("[setup:mac-asr] SenseVoiceSmall int8 模型文件已存在且指纹正确，跳过下载。");
    return;
  }

  const tempDir = await mkdtemp(join(configDir, ".asr-setup-"));
  const archivePath = join(tempDir, archiveName);
  const extractedDir = join(tempDir, "extract");
  try {
    await downloadArchive(archivePath);
    await mkdir(extractedDir, { recursive: true });
    await run("tar", ["-xjf", archivePath, "-C", extractedDir]);
    const modelFolder = await findModelFolder(extractedDir);
    if (!modelFolder) throw new Error("归档中没有同时包含 model.int8.onnx 与 tokens.txt 的目录。");

    const downloadedModel = join(modelFolder, "model.int8.onnx");
    const downloadedTokens = join(modelFolder, "tokens.txt");
    await verifyModelHashes(downloadedModel, downloadedTokens, { skip: skipSha256 });
    await mkdir(modelDir, { recursive: true, mode: 0o700 });
    await copyFile(downloadedModel, modelPath);
    await copyFile(downloadedTokens, tokensPath);
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

async function main() {
  if (process.platform !== "darwin") {
    console.warn("[setup:mac-asr] 当前系统不是 macOS，仍按本机 Python 环境继续安装。");
  }
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await ensurePythonEnvironment();
  await installModelIfMissing();

  if (!(await isNonemptyFile(modelPath)) || !(await isNonemptyFile(tokensPath))) {
    throw new Error("模型完整性检查失败，model.int8.onnx 或 tokens.txt 缺失/为空。");
  }
  await verifyModelHashes(modelPath, tokensPath, { skip: shouldSkipSha256() });
  await run(venvPython, ["-c", "import sherpa_onnx; print('sherpa_onnx import OK')"]);
  console.log(`[setup:mac-asr] 初始化完成。模型目录：${modelDir}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] || "").href) main().catch((error) => {
  console.error(`[setup:mac-asr] 初始化失败：${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
