// Scan the entire index (including binary blobs and symlink targets). Report rule names only.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const git = (...args) => execFileSync("git", args, { maxBuffer: 64 * 1024 * 1024 });
const indexedEntries = git("ls-files", "--stage", "-z").toString().split("\0").filter(Boolean);
if (!indexedEntries.length) throw new Error("Empty index");

// The public theme is an intentional, finite artwork allow-list. Brand mark files and every
// other binary asset remain private or blocked from the public source index.
const THEME_DIR = "apps/mobile-web/public/theme/";
const THEME_WEBP = [
  "sun.webp", "moon.webp", "glass.webp", "glass-night.webp", "sakura.webp", "sakura-night.webp",
  "bare.webp", "goods.webp", "surprise.webp",
  "chatgpt.webp", "chatgpt-face.webp", "chatgpt-motion.webp",
  "claude.webp", "claude-face.webp", "claude-motion.webp",
  "cursor.webp", "cursor-face.webp", "cursor-motion.webp",
  "deepseek.webp", "deepseek-face.webp", "deepseek-motion.webp",
  "doubao.webp", "doubao-face.webp", "doubao-motion.webp",
  "gemini.webp", "gemini-face.webp", "gemini-motion.webp",
  "glm.webp", "glm-face.webp", "glm-motion.webp",
  "grok.webp", "grok-face.webp", "grok-motion.webp",
  "kimi.webp", "kimi-face.webp", "kimi-motion.webp",
  "qwen.webp", "qwen-face.webp", "qwen-motion.webp",
  "terminal.webp", "terminal-face.webp", "terminal-motion.webp",
  "workbuddy.webp", "workbuddy-face.webp", "workbuddy-motion.webp",
].map((name) => THEME_DIR + name);
const THEME_FILES = new Set([...THEME_WEBP, THEME_DIR + "LICENSE-ASSETS.md"]);
const PUBLIC_MEDIA_GIFS = new Set(["docs/media/demo-slingshot.gif", "docs/media/demo-props.gif"]);
const isThemeFile = (file) => file.startsWith(THEME_DIR);
const isAllowedThemeFile = (file) => THEME_FILES.has(file);
const isAllowedMediaGif = (file) => PUBLIC_MEDIA_GIFS.has(file);
const blocked = /(^|\/)(?:refs|node_modules|dist(?:-demo)?|dist-release|build|\.gradle|\.cache|DerivedData|xcuserdata|local-theme|[^/]*-assets|\.env(?:\..*)?|LocalSigning\.xcconfig|\.vpad|(?:win-helper|win-app)\/(?:bin|obj))(\/|$)|^(?:STATE\.md|docs\/(?:briefs|tasks)\/)|\.(?:pem|p8|p12|mobileprovision|ipa|log|sqlite|onnx|jsonl|exe|dll|pdb|ico|zip|apk|aab|aar|dex|class|jar|keystore|jks)$/i;
// Cover forced additions too, including the wrapper restored locally by build-android.
const privateAndroid = /^apps\/android\/android\/(?:local\.properties$|(?:app\/)?google-services\.json$|gradle\/wrapper\/gradle-wrapper\.jar$|capacitor-cordova-android-plugins\/|app\/src\/main\/assets\/)/i;
const rules = [
  ["home path", /\/(?:Users|home)\/[\w.-]+\//],
  ["personal domain", /\b[\w.-]+\.xyz\b/i],
  ["local email", /[\w.+-]+@[\w.-]+\.local\b/i],
  ["device identifier", /\b[0-9a-f]{8}-[0-9a-f]{16}\b/i],
  ["signing team", /\bDEVELOPMENT_TEAM\s*=\s*"?[A-Z0-9]{10}\b/],
  ["key material", /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/],
  ["access token", /\b(?:github_pat_|gh[pousr]_|sk-(?:proj-)?|xox[baprs]-)[\w-]{20,}|\bAKIA[A-Z0-9]{16}\b/],
  ["literal credential", /\b(?:api[_-]?key|access[_-]?token|password|client[_-]?secret)\b["']?\s*[:=]\s*["'][^"'\s]{12,}["']/i],
  ["pairing URL", /[#&]key=[\w+/%=-]{32,}/],
];
let hits = 0;
function reject(rule) {
  console.error("Public file check failed — " + rule);
  hits++;
}
// Include untracked public-theme files as well, so a local run catches a rogue asset before staging.
const untrackedTheme = git("ls-files", "--others", "--exclude-standard", "-z").toString().split("\0")
  .filter((file) => file && file.startsWith(THEME_DIR));
const entries = [
  ...indexedEntries.map((entry) => {
    const tab = entry.indexOf("\t");
    const [mode, hash, stage] = entry.slice(0, tab).split(" ");
    return { mode, hash, stage, file: entry.slice(tab + 1), tracked: true };
  }),
  ...untrackedTheme.map((file) => ({ mode: "100644", hash: "", stage: "0", file, tracked: false })),
];
for (const { mode, hash, stage, file, tracked } of entries) {
  const allowedTheme = isAllowedThemeFile(file);
  if (isThemeFile(file) && !allowedTheme) reject("unexpected public theme file");
  if (privateAndroid.test(file)) reject("private Android build or local file");
  if (privateAndroid.test(file) || (blocked.test(file) && !allowedTheme) || (/[.]webp$/i.test(file) && !allowedTheme) || stage !== "0" || !["100644", "100755", "120000"].includes(mode)) {
    reject("forbidden path or mode");
    continue;
  }
  const data = tracked ? git("cat-file", "blob", hash) : readFileSync(file);
  const body = data.toString("utf8");
  if (mode === "120000" && (file !== "apps/ios/ios/App/CapApp-SPM/symlinks/capacitor-ios" ||
      body !== "../../../../node_modules/@capacitor/ios")) reject("unexpected symlink");
  if (data.includes(0) && !file.endsWith(".png") && !allowedTheme && !isAllowedMediaGif(file)) reject("unexpected binary");
  const text = file + "\n" + body;
  for (const [rule, pattern] of rules) if (pattern.test(text)) reject(rule);
  for (const [ip] of text.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) {
    // RFC 6762 link-local multicast is a protocol constant, not a deployment address.
    if (/^apps\/desktop\/src\/mdns(?:\.test)?\.ts$/.test(file) && /^224\.0\.0\.251$/.test(ip)) continue;
    // Permit loopback, unspecified, private and documentation networks used by tests.
    if (!/^(?:0\.0\.0\.0$|127\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|192\.0\.2\.|198\.51\.100\.|203\.0\.113\.)/.test(ip)) reject("public IPv4");
  }
}
console.log("Scanned %d indexed files, %d findings", entries.length, hits);
if (hits) process.exitCode = 1;
