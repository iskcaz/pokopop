#!/usr/bin/env node
// pnpm build:android [--release]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const root = resolve(import.meta.dirname, "..");
const project = join(root, "apps/android/android");
const wrapper = "gradle/wrapper/gradle-wrapper.jar";
// The exact wrapper bundled by @capacitor/cli 9.2.1 (Gradle 9.8.2).
const wrapperHash = "3b8a25775a69158b5ad2b1d17a80a88dc7b40a352a73eb27d06c612a7ce68e98";
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const keys = ["POKOPOP_ANDROID_KEYSTORE", "POKOPOP_ANDROID_KEYSTORE_PASSWORD",
  "POKOPOP_ANDROID_KEY_ALIAS", "POKOPOP_ANDROID_KEY_PASSWORD"];

export function ensureWrapper(directory = project) {
  const file = join(directory, wrapper);
  const present = existsSync(file);
  // A clean checkout contains no JAR. Read exactly one file from the lockfile-pinned CLI,
  // never download an executable from an arbitrary URL or unpack the template over the app.
  const bytes = present ? readFileSync(file) :
    execFileSync("tar", ["-xOzf", "android-template.tar.gz", wrapper], {
      cwd: join(root, "apps/android/node_modules/@capacitor/cli/assets"),
    });
  if (sha256(bytes) !== wrapperHash) throw new Error("Gradle wrapper SHA-256 校验失败");
  if (!present) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes, { flag: "wx" });
  }
  return file;
}

export function buildEnv(env, release, home = homedir()) {
  const tools = join(home, ".local/build-tools");
  const jdk = join(tools, "jdk21/Contents/Home");
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT || join(tools, "android-sdk");
  const result = { ...env, ANDROID_HOME: sdk, ANDROID_SDK_ROOT: sdk };
  if (!env.JAVA_HOME && existsSync(jdk)) result.JAVA_HOME = jdk;
  if (release) {
    const missing = keys.filter(key => !env[key]);
    if (missing.length) throw new Error("缺少 release 签名环境变量 " + missing.join(", "));
    const file = resolve(env.POKOPOP_ANDROID_KEYSTORE);
    if (!statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error("POKOPOP_ANDROID_KEYSTORE 文件不存在");
    result.POKOPOP_ANDROID_KEYSTORE = file;
  } else {
    for (const key of keys) delete result[key];
  }
  return result;
}

function pnpm(args, env) {
  const opts = { cwd: root, env, stdio: "inherit" };
  const cli = env.npm_execpath;
  if (cli && /\.[cm]?js$/i.test(cli)) execFileSync(process.execPath, [cli, ...args], opts);
  else if (cli && !/\.(cmd|bat)$/i.test(cli)) execFileSync(cli, args, opts);
  else if (process.platform === "win32") execFileSync("cmd.exe", ["/d", "/c", "pnpm.cmd", ...args], opts);
  else execFileSync("pnpm", args, opts);
}

function main() {
  const { values: { release } } = parseArgs({ options: { release: { type: "boolean", default: false } } });
  const env = buildEnv(process.env, release);
  const webEnv = buildEnv(env, false);
  // Regenerate the app icon deterministically from the public 512px source.
  execFileSync(process.execPath, [join(root, "scripts/generate-android-icons.mjs")], { cwd: root, env: webEnv, stdio: "inherit" });
  pnpm(["--filter", "@vpad/android", "run", "sync"], webEnv);
  const jar = ensureWrapper();
  const java = env.JAVA_HOME ? join(env.JAVA_HOME, "bin", process.platform === "win32" ? "java.exe" : "java") : "java";
  const variant = release ? "release" : "debug";
  const task = release ? ":app:assembleRelease" : ":app:assembleDebug";
  execFileSync(java, ["-jar", jar, "--no-daemon", ":app:testDebugUnitTest", task],
    { cwd: project, env, stdio: "inherit" });

  const source = join(project, "app/build/outputs/apk", variant, "app-" + variant + ".apk");
  if (!statSync(source, { throwIfNoEntry: false })?.size) throw new Error("缺少可安装的 " + variant + " APK");
  const output = join(root, "dist-release/android");
  mkdirSync(output, { recursive: true });
  const file = join(output, "PokoPop-android-" + variant + ".apk");
  copyFileSync(source, file);
  const bytes = readFileSync(file);
  console.log(file + " (" + bytes.length + " bytes)\nSHA-256 " + sha256(bytes));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { main(); }
  catch (error) { console.error("Android 构建失败，" + error.message); process.exitCode = 1; }
}
